/**
 * Muse API 直注册探针（借鉴第三方注册机协议层，2026-10-27）
 *
 * 协议（第三方 2026-10-02 真机抓包，本次验证是否仍有效）：
 *   GET  /                         预热 → datr cookie
 *   POST /api/auth/native/restart  重置会话 → csrf_token
 *   POST /api/auth/caa-events      客户端事件上报（反爬）
 *   POST /api/falco                风控检测上报
 *   POST /api/auth/native/send-otp     body {contact_point, region:"US"} + Hatch 头
 *   POST /api/auth/native/confirm-otp  body {otp_code} + Hatch 头
 *
 * 用法：node scripts/probe-muse-api.js
 * 出口：走 config.proxyHost:proxyPort（当前 Clash 127.0.0.1:7897，机房 IP——预计 confirm 后被地区闸拦，但验证前三步接口是否有效）
 * 邮箱：config.mailProvider（opcinbox，服务端直接解析 code）
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const config = require('../config.json');
const { MailProvider } = require('../src/mailProvider');

const BASE = 'https://muse.ai';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OUT = path.resolve(__dirname, '..', 'probe-api-result.json');
const log = (...a) => console.log('[probe-api]', ...a);

const proxy = config.proxyHost ? { host: config.proxyHost, port: config.proxyPort } : null;
const agent = proxy ? new HttpsProxyAgent(`http://${proxy.host}:${proxy.port}`) : undefined;
const http = axios.create({ proxy: false, httpsAgent: agent, timeout: 30000 });

// 简易 cookie jar
const cookieJar = new Map();
function storeCookies(resp) {
    const setCookie = resp.headers?.['set-cookie'];
    if (Array.isArray(setCookie)) {
        for (const c of setCookie) {
            const [pair] = c.split(';');
            const idx = pair.indexOf('=');
            if (idx > 0) cookieJar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
        }
    }
}
function cookieHeader() {
    return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}
function baseHeaders(extra = {}) {
    return {
        'User-Agent': UA,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
        'Origin': BASE,
        'Referer': `${BASE}/join`,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Cookie: cookieHeader(),
        ...extra,
    };
}

const result = { steps: [], ok: false };
function step(name, data) {
    result.steps.push({ name, ...data });
    log(`${name}: ${data.status || ''} ${data.note || ''}`);
}

async function main() {
    // ---------- 0) 邮箱 ----------
    const mailProvider = new MailProvider({
        baseUrl: config.mailBaseUrl,
        adminPassword: config.mailAdminPassword,
        sitePassword: config.mailSitePassword,
        domain: '',
        provider: config.mailProvider,
        adminEmail: config.mailAdminEmail,
        adminToken: config.mailAdminToken,
        userType: config.mailUserType,
        proxy,
    });
    let email = '';
    try {
        const created = await mailProvider.createAddress();
        email = created?.address || created?.email || String(created || '');
        log('邮箱:', email);
        result.email = email;
    } catch (e) {
        step('create_email', { status: 'FAIL', note: e.message });
        fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
        return;
    }

    // ---------- 1) 预热 GET / ----------
    try {
        const r = await http.get(`${BASE}/`, {
            headers: baseHeaders({ Accept: 'text/html,application/xhtml+xml,*/*', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }),
        });
        storeCookies(r);
        step('warmup', { status: `HTTP ${r.status}`, note: `datr=${cookieJar.has('datr')}` });
    } catch (e) {
        step('warmup', { status: 'ERR', note: e.message });
    }

    // ---------- 2) restart → csrf ----------
    let csrf = '';
    try {
        const r = await http.post(`${BASE}/api/auth/native/restart`, {}, { headers: baseHeaders() });
        storeCookies(r);
        const data = typeof r.data === 'string' ? safeJson(r.data) : r.data;
        csrf = data?.csrf_token || '';
        step('restart', { status: `HTTP ${r.status}`, note: `csrf=${csrf ? csrf.slice(0, 12) + '...' : '(空)'} body=${JSON.stringify(data).slice(0, 200)}` });
    } catch (e) {
        step('restart', { status: 'ERR', note: `${e.response?.status || ''} ${e.message} body=${JSON.stringify(e.response?.data || {}).slice(0, 300)}` });
        fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
        return;
    }

    // ---------- 3) 风控上报（失败不阻断） ----------
    const hatch = csrf ? {
        'X-Hatch-CSRF-Token': csrf,
        'X-Hatch-Waterfall-Id': require('crypto').randomUUID(),
        'X-Hatch-Caa-Reg-Entry-Point': 'login_home',
    } : {};
    for (const [name, url] of [['caa-events', '/api/auth/caa-events'], ['falco', '/api/falco']]) {
        try {
            const r = await http.post(`${BASE}${url}`, name === 'falco' ? { device: require('crypto').randomUUID(), events: [] } : { events: [{ type: 'page_view', path: '/join', ts: Date.now() }] }, { headers: baseHeaders(hatch) });
            step(name, { status: `HTTP ${r.status}` });
        } catch (e) {
            step(name, { status: 'ERR(忽略)', note: e.message });
        }
    }

    // ---------- 4) send-otp ----------
    try {
        const r = await http.post(`${BASE}/api/auth/native/send-otp`, { contact_point: email, region: 'US' }, { headers: baseHeaders(hatch) });
        storeCookies(r);
        const data = typeof r.data === 'string' ? safeJson(r.data) : r.data;
        step('send-otp', { status: `HTTP ${r.status}`, note: JSON.stringify(data).slice(0, 300) });
    } catch (e) {
        step('send-otp', { status: 'ERR', note: `${e.response?.status || ''} ${e.message} body=${JSON.stringify(e.response?.data || {}).slice(0, 300)}` });
        fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
        return;
    }

    // ---------- 5) 等 OTP（轮询邮箱） ----------
    let otp = '';
    for (let i = 0; i < 24; i++) {
        await new Promise(s => setTimeout(s, 5000));
        try {
            const mails = await mailProvider.getMailsByAddress(email, 5, 0);
            const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
            if (list.length > 0) {
                otp = list[0]?.code || (list[0]?.body || '').match(/\b(\d{6})\b/)?.[1] || '';
                if (otp) { step('otp', { status: `第${i + 1}轮收到`, note: otp }); break; }
            }
        } catch (e) { /* 继续轮询 */ }
    }
    if (!otp) {
        step('otp', { status: 'TIMEOUT', note: '120 秒未收到验证码' });
        fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
        return;
    }

    // ---------- 6) confirm-otp ----------
    let frlToken = '';
    try {
        const r = await http.post(`${BASE}/api/auth/native/confirm-otp`, { otp_code: otp }, { headers: baseHeaders(hatch) });
        storeCookies(r);
        const data = typeof r.data === 'string' ? safeJson(r.data) : r.data;
        step('confirm-otp', { status: `HTTP ${r.status}`, note: JSON.stringify(data).slice(0, 400) });
        result.confirmData = data;
        // 注意：真实 token 字段是 auth_meta_session.frl_access_token（不是 access_token）
        const meta = data?.auth_meta_session || data?.data?.auth_meta_session || {};
        frlToken = meta.frl_access_token || data?.access_token || data?.accessToken || '';
        result.accessToken = frlToken || '';
        result.accountId = meta.frl_account_id || '';
        result.ok = !!frlToken;
        if (frlToken) step('token', { status: 'OK', note: `frl_account_id=${result.accountId}` });
    } catch (e) {
        step('confirm-otp', { status: 'ERR', note: `${e.response?.status || ''} ${e.message} body=${JSON.stringify(e.response?.data || {}).slice(0, 300)}` });
        fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
        return;
    }

    // ---------- 7) 读账号自己的邀请码（8 个兼容路径，只读不写） ----------
    if (frlToken) {
        const authHeader = { Authorization: `Bearer ${frlToken}` };
        const paths = [
            '/api/auth/native/invite-code', '/api/auth/native/invite',
            '/api/invite/code', '/api/invite', '/api/referral/code', '/api/referral',
            '/api/user/invite-code', '/api/user/referral',
        ];
        let ownCode = '';
        for (const p of paths) {
            try {
                const r = await http.get(`${BASE}${p}`, { headers: baseHeaders(authHeader) });
                if (r.status !== 200) continue;
                const d = typeof r.data === 'string' ? safeJson(r.data) : r.data;
                ownCode = extractInviteCode(d) || '';
                step(`own-invite ${p}`, { status: `HTTP ${r.status}`, note: ownCode ? `码=${ownCode}` : JSON.stringify(d).slice(0, 150) });
                if (ownCode) break;
            } catch (e) {
                step(`own-invite ${p}`, { status: 'ERR', note: e.message });
            }
        }
        result.ownInviteCode = ownCode;
        if (!ownCode) step('own-invite', { status: '未读到', note: '8 个路径都没返回邀请码' });
    }

    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    log('完成，结果:', OUT, 'ok=', result.ok);
}

function safeJson(t) { try { return JSON.parse(t); } catch { return { _raw: String(t).slice(0, 200) }; } }

const INVITE_KEYS = new Set(['invite_code', 'invitecode', 'referral_code', 'referralcode', 'invite_code_value', 'referral_code_value']);
function extractInviteCode(data, parentKey = '') {
    if (Array.isArray(data)) {
        for (const item of data) { const c = extractInviteCode(item, parentKey); if (c) return c; }
        return '';
    }
    if (data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data)) {
            const nk = String(k).replace(/-/g, '_').toLowerCase();
            if (typeof v === 'string') {
                const cand = v.trim();
                const isField = INVITE_KEYS.has(nk);
                const isNested = nk === 'code' && /invite|referral/i.test(parentKey);
                if ((isField || isNested) && /^[A-Za-z0-9_-]{4,64}$/.test(cand)) return cand;
            }
            const c = extractInviteCode(v, nk);
            if (c) return c;
        }
    }
    return '';
}

main().catch(e => {
    log('未处理异常:', e.message);
    result.steps.push({ name: 'fatal', status: 'ERR', note: e.message });
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    process.exit(1);
});

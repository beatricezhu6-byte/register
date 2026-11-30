/**
 * Outlook 邮箱客户端（port 参考包 core/outlook_client.py 的"直连"路径）
 *
 * 参考包原先用 refresh_token 调远端 mail.chatai.codes 私有服务取信；
 * 该服务是对方的，我们改用"本机直连"等价路径：
 *   - refresh_token → Microsoft OAuth access_token（Graph / Outlook REST / Live IMAP 多端点回退）
 *   - Graph 拉收件箱（JSON，免 MIME）
 *   - IMAP XOAUTH2 直连 outlook.office365.com（imapflow，mailparser 解析）
 *   - fetchLatestOtp 用 settle 状态机：抓到首封后再等 settle 秒看有无更晚的，避免吃到旧 OTP
 *
 * 账号来源：SQLite 邮箱池（emailStore.claimNextOutlook）。
 */
const axios = require('axios');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { looksLikeMuseEmail, looksLikeOpenaiEmail, extractOtp } = require('./otpUtils');
const { runSettleLoop } = require('./settleLoop');
const emailStore = require('../store/emailStore');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const _CONTEXT_CACHE = new Map();
let _REMOTE_DISABLED = false;
const _MS_TOKEN_CACHE = new Map();
const _MS_TOKEN_FATAL_CACHE = new Map();

function _cacheKey(email) { return String(email || '').trim().toLowerCase(); }

function _tokenCacheKey(account) { return `${account.email}|${account.client_id}|${account.refresh_token.slice(0, 24)}`; }

function _isOauthFatal(text) {
    const s = String(text || '');
    return /invalid_grant/.test(s) && /(AADSTS70000|AADSTS65001|unauthorized or expired|has not consented)/.test(s);
}

function _compactOauthError(text) {
    const s = String(text || '').replace(/\\n/g, ' ').trim();
    if (/AADSTS70000/.test(s)) return 'AADSTS70000: refresh_token 未授权或授权已过期';
    if (/AADSTS65001/.test(s)) return 'AADSTS65001: 当前 client_id 未获用户授权';
    return s.slice(0, 240);
}

function _msTokenFatalReason(account) {
    const cached = _MS_TOKEN_FATAL_CACHE.get(_tokenCacheKey(account));
    if (!cached) return null;
    const [reason, exp] = cached;
    if (exp > Date.now()) return reason;
    _MS_TOKEN_FATAL_CACHE.delete(_tokenCacheKey(account));
    return null;
}

async function _postForm(url, data) {
    const resp = await axios.post(url, new URLSearchParams(data).toString(), {
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
        },
        timeout: 30000,
    });
    return { status: resp.status, data: resp.data || {}, text: typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data) };
}

/** refresh_token → access_token（Graph / Outlook REST / Live IMAP 多端点回退） */
async function _msAccessToken(account, preferredKind) {
    preferredKind = String(preferredKind || '').trim().toLowerCase() || null;
    const fatal = _msTokenFatalReason(account);
    if (fatal) throw new Error(`Microsoft OAuth 换 token 失败: ${fatal}`);
    const key = _tokenCacheKey(account);
    const cached = _MS_TOKEN_CACHE.get(key);
    const now = Date.now();
    if (cached && cached.exp - now > 120000) {
        const [kind, token] = cached.val.split(':', 1).length ? [cached.val.split(':')[0], cached.val.slice(cached.val.indexOf(':') + 1)] : ['graph', cached.val];
        if (!preferredKind || kind === preferredKind) return { token, kind };
    }

    const attempts = [
        ['graph', 'https://login.microsoftonline.com/common/oauth2/v2.0/token', {
            client_id: account.client_id, grant_type: 'refresh_token', refresh_token: account.refresh_token,
            scope: 'https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read offline_access',
        }],
        ['graph', 'https://login.microsoftonline.com/common/oauth2/token', {
            client_id: account.client_id, grant_type: 'refresh_token', refresh_token: account.refresh_token,
            resource: 'https://graph.microsoft.com',
        }],
        ['outlook', 'https://login.microsoftonline.com/common/oauth2/token', {
            client_id: account.client_id, grant_type: 'refresh_token', refresh_token: account.refresh_token,
            resource: 'https://outlook.office.com',
        }],
        ['outlook', 'https://login.microsoftonline.com/common/oauth2/v2.0/token', {
            client_id: account.client_id, grant_type: 'refresh_token', refresh_token: account.refresh_token,
            scope: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access',
        }],
    ];
    if (preferredKind) {
        const filtered = attempts.filter(a => a[0] === preferredKind);
        if (filtered.length) attempts.splice(0, attempts.length, ...filtered);
    }

    let lastText = '';
    for (const [kind, url, payload] of attempts) {
        let resp;
        try { resp = await _postForm(url, payload); } catch (e) { lastText = e.message; continue; }
        const data = resp.data || {};
        if (resp.status === 200 && data.access_token) {
            const token = String(data.access_token);
            const expiresIn = parseInt(data.expires_in, 10) || 3600;
            _MS_TOKEN_CACHE.set(key, { val: `${kind}:${token}`, exp: now + Math.max(300000, (expiresIn - 60) * 1000) });
            return { token, kind };
        }
        lastText = (typeof resp.text === 'string' ? resp.text : JSON.stringify(resp.data || '')).slice(0, 500);
        if (_isOauthFatal(lastText)) {
            _MS_TOKEN_FATAL_CACHE.set(key, [_compactOauthError(lastText), Date.now() + 600000]);
            throw new Error(`Microsoft OAuth 换 token 失败: ${_compactOauthError(lastText)}`);
        }
    }
    throw new Error(`Microsoft OAuth 换 token 失败: ${lastText}`);
}

/** Live IMAP(New) token：login.live.com 不带 scope 换 IMAP.AccessAsUser.All */
async function _liveImapAccessToken(account) {
    const key = _tokenCacheKey(account) + '|live_imap';
    const cached = _MS_TOKEN_CACHE.get(key);
    const now = Date.now();
    if (cached && cached.exp - now > 120000) {
        return cached.val.startsWith('live_imap:') ? cached.val.slice('live_imap:'.length) : cached.val;
    }
    let resp;
    try {
        resp = await _postForm('https://login.live.com/oauth20_token.srf', {
            client_id: account.client_id, grant_type: 'refresh_token', refresh_token: account.refresh_token,
        });
    } catch (e) { throw new Error(`Live IMAP 换 token 失败: ${e.message}`); }
    const data = resp.data || {};
    const token = String(data.access_token || '');
    if (resp.status === 200 && token) {
        const expiresIn = parseInt(data.expires_in, 10) || 3600;
        _MS_TOKEN_CACHE.set(key, { val: `live_imap:${token}`, exp: now + Math.max(300000, (expiresIn - 60) * 1000) });
        return token;
    }
    throw new Error(`Live IMAP 换 token 失败: ${(typeof resp.text === 'string' ? resp.text : JSON.stringify(resp.data || '')).slice(0, 500)}`);
}

function _normalizeMsMessage(m) {
    const from = (m.from && m.from.emailAddress) || {};
    const body = (m.body && m.body.content) || '';
    const received = m.receivedDateTime || m.DateTimeReceived || m.date || '';
    return {
        id: m.id || m.Id || '',
        subject: m.subject || m.Subject || '',
        from: from.address || from.Address || '',
        fromName: from.name || from.Name || '',
        receivedDateTime: received,
        date: received,
        text: m.bodyPreview || m.BodyPreview || '',
        content: body,
        html: body,
    };
}

async function _fetchGraphMessages(token) {
    const resp = await axios.get('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT, Prefer: 'outlook.body-content-type="html"' },
        params: { $top: '20', $orderby: 'receivedDateTime desc', $select: 'id,subject,from,receivedDateTime,bodyPreview,body' },
        timeout: 30000,
    });
    const rows = (resp.data && resp.data.value) || [];
    return rows.map(m => ({ ..._normalizeMsMessage(m), _fetch_source: 'graph' }));
}

async function _fetchOutlookRestMessages(token) {
    const paramSets = [
        { $top: '20', $orderby: 'ReceivedDateTime desc', $select: 'Id,Subject,From,ReceivedDateTime,BodyPreview,Body' },
        { $top: '20', $orderby: 'DateTimeReceived desc', $select: 'Id,Subject,From,DateTimeReceived,BodyPreview,Body' },
        { $top: '20' },
    ];
    let data = null, lastText = '';
    for (const params of paramSets) {
        try {
            const resp = await axios.get('https://outlook.office.com/api/v2.0/me/mailfolders/inbox/messages', {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
                params, timeout: 30000,
            });
            if (resp.status === 200) { data = resp.data; break; }
            lastText = JSON.stringify(resp.data || '').slice(0, 500);
        } catch (e) { lastText = e.message; }
    }
    if (!data) throw new Error(`Outlook REST 失败: ${lastText}`);
    const rows = data.value || [];
    return rows.map(m => {
        const fromObj = m.From || m.from || {};
        const emailAddr = (fromObj.EmailAddress || fromObj.emailAddress) || {};
        const bodyObj = m.Body || m.body || {};
        const received = m.ReceivedDateTime || m.DateTimeReceived || m.receivedDateTime || '';
        return {
            id: m.Id || m.id || '',
            subject: m.Subject || m.subject || '',
            from: emailAddr.Address || emailAddr.address || '',
            fromName: emailAddr.Name || emailAddr.name || '',
            receivedDateTime: received, date: received,
            text: m.BodyPreview || m.bodyPreview || '',
            content: bodyObj.Content || bodyObj.content || '',
            html: bodyObj.Content || bodyObj.content || '',
            _fetch_source: 'outlook_rest',
        };
    });
}

async function _parseRawMessage(buffer) {
    const parsed = await simpleParser(buffer);
    const fromText = parsed.from && parsed.from.text ? parsed.from.text : '';
    const toText = parsed.to && parsed.to.text ? parsed.to.text : '';
    const dateIso = parsed.date ? new Date(parsed.date).toISOString() : '';
    return {
        subject: parsed.subject || '',
        from: fromText,
        to: toText,
        date: dateIso,
        receivedDateTime: dateIso,
        text: parsed.text || '',
        html: parsed.html || '',
        _fetch_source: 'imap',
    };
}

async function _fetchImapDirectMessages(account) {
    let token, tokenSource;
    try { token = await _liveImapAccessToken(account); tokenSource = 'live_imap'; }
    catch (e) {
        try { const r = await _msAccessToken(account, 'outlook'); token = r.token; tokenSource = 'entra_outlook'; }
        catch (e2) { throw new Error(`IMAP 取 token 失败: ${e.message} / ${e2.message}`); }
    }
    const client = new ImapFlow({ host: 'outlook.office365.com', port: 993, secure: true, auth: { user: account.email, accessToken: token } });
    const out = [];
    try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ all: true }, { uid: true });
            const last = uids.slice(-20);
            if (last.length) {
                for await (const msg of client.fetch(last, { uid: true, source: true })) {
                    if (msg.source) {
                        try { out.push({ ...(await _parseRawMessage(msg.source)), _fetch_source: tokenSource === 'live_imap' ? 'imap_new' : 'imap_entra' }); }
                        catch (_) { /* ignore parse error */ }
                    }
                }
            }
        } finally { lock.release(); }
    } finally {
        await client.logout().catch(() => {});
    }
    return out;
}

// ===================== 公共接口 =====================
function _rowToAccount(row) {
    if (!row) return null;
    return { email: row.email, password: row.password, client_id: row.client_id, refresh_token: row.refresh_token };
}

function getAccountContext(email) {
    const key = _cacheKey(email);
    if (_CONTEXT_CACHE.has(key)) return _CONTEXT_CACHE.get(key);
    const row = emailStore.getOutlookByEmail(email);
    const acct = _rowToAccount(row);
    if (acct) _CONTEXT_CACHE.set(key, acct);
    return acct;
}

function pickAccount() {
    const row = emailStore.claimNextOutlook();
    if (!row) throw new Error('Outlook 账号池没有可用账号，请先导入 Outlook 账号');
    const acct = _rowToAccount(row);
    _CONTEXT_CACHE.set(_cacheKey(acct.email), acct);
    return acct;
}

function releaseAccount(email, status = 'available') {
    emailStore.releaseOutlook(email, status);
    _CONTEXT_CACHE.delete(_cacheKey(email));
}

function _parseEmailTs(item) {
    const raw = item.date || item.receivedDateTime || item.createTime || item.receivedAt || '';
    if (!raw) return null;
    const d = new Date(raw);
    if (!isNaN(d.getTime())) return d.getTime();
    return null;
}

/**
 * 双协议轮询取 OTP（settle 状态机）。
 * @param email 目标邮箱
 * @param opts.after_ts 只看此时间戳(秒)之后的邮件
 * @param opts.max_wait / poll_interval / settle_seconds
 * @param opts.brand 'muse'（默认）| 'openai' 过滤品牌
 * @param opts.stop_check 周期性中断检查
 */
async function fetchLatestOtp(email, opts = {}) {
    const account = getAccountContext(email);
    if (!account) throw new Error(`未找到 ${email} 的 Outlook 账号上下文，无法取 OTP`);
    const brandFilter = opts.brand === 'openai' ? looksLikeOpenaiEmail : looksLikeMuseEmail;
    const fetchOnce = async () => {
        let fetched = [];
        try {
            const { token, kind } = await _msAccessToken(account);
            fetched = await (kind === 'graph' ? _fetchGraphMessages(token) : _fetchOutlookRestMessages(token));
        } catch (_) { /* graph/rest 失败，试 IMAP */ }
        if (!fetched.length) {
            try { fetched = await _fetchImapDirectMessages(account); } catch (_) { /* ignore */ }
        }
        return fetched;
    };
    return runSettleLoop(fetchOnce, { ...opts, brandFilter });
}

/** 快速取最近若干封邮件（checkInbox 兼容；不做 settle） */
async function peekMessages(email, limit = 5) {
    const account = getAccountContext(email);
    if (!account) return [];
    let msgs = [];
    try { const { token, kind } = await _msAccessToken(account); msgs = await (kind === 'graph' ? _fetchGraphMessages(token) : _fetchOutlookRestMessages(token)); }
    catch (_) { try { msgs = await _fetchImapDirectMessages(account); } catch (_) { msgs = []; } }
    return msgs.slice(0, limit);
}

module.exports = {
    pickAccount, getAccountContext, releaseAccount, fetchLatestOtp, peekMessages,
    // 测试/外部直接给定账号取 OTP
    fetchOtpWithAccount: (account, opts) => { _CONTEXT_CACHE.set(_cacheKey(account.email), account); return fetchLatestOtp(account.email, opts); },
};

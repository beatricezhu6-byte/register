/**
 * Muse（Meta Muse）注册器（生产版，由 probe-muse.js 流程化而来）
 * 流程：opcinbox 临时邮箱 → 6 位验证码 → 姓名生日 → 终态判定（地区闸 / 成功）→ 兑换邀请码（仅成功）→ 绑卡（注册成功才走）
 * 用法：node scripts/muse-register.js --count=1 --mode=full|probe
 *   full  = 完整注册（消耗邮箱，落 muse-accounts.json，成功后自动兑换邀请码 + 从卡池领卡绑卡）
 *   probe = 仅探测页面（不消耗邮箱，验证出口 IP 是否过地区闸）
 * 邀请码：注册成功后自动走 Settings → General → Usage → Redeem invite code。
 *         想填哪个填哪个，优先级：--invite=码（控制台输入框）> config.museInviteCodes 码池轮换
 *         > config.museInviteCode 单码；都为空则跳过。每个账号用了哪个码记入 muse-accounts.json。
 *         48 小时兑换窗（从建号即开始计时），双方各得 10 亿 tokens，一号一码
 * 地区伪装：en-US + America/New_York（BrowserService locale/timezone，见 src/browserService.js）
 * 代理轮换：一号一节点（Clash 美国节点组，见 src/proxyRotator.js）
 * 银行卡池：消耗制，一张卡默认最多 9 次（config.museCardMaxUse 可改），用完自动停用；
 *           卡信息存 payment-cards.json（gitignore），控制台「银行卡池」页导入
 * 已知限制：机房出口 IP 会被 Meta 地区闸拦（muse.ai/access 等候名单），需美国住宅 IP
 */
const fs = require('fs');
const path = require('path');
const { BrowserService } = require('../src/browserService');
const { MailProvider } = require('../src/mailProvider');
const { ProxyRotator } = require('../src/proxyRotator');
const { consumeCard, releaseCard } = require('../src/paymentCardPool');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const MUSE_URL = 'https://muse.ai/join';
// 打包版 asar 只读：结果/截图落 GPT_REGISTER_DATA_DIR（userData），开发模式仍为项目根
const DATA_DIR = process.env.GPT_REGISTER_DATA_DIR ? path.resolve(process.env.GPT_REGISTER_DATA_DIR) : path.resolve(__dirname, '..');
const RESULT_FILE = path.join(DATA_DIR, 'muse-accounts.json');
const SHOT_DIR = path.join(DATA_DIR, 'debug-screenshots');

// ---------- 参数解析 ----------
function getArg(name, def) {
    const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(`--${name}=`.length) : def;
}
const COUNT = Math.max(1, Math.min(100, parseInt(getArg('count', '1'), 10) || 1));
const MODE = getArg('mode', 'full') === 'probe' ? 'probe' : 'full';

// ---------- 邀请码来源（优先级从高到低） ----------
// 1) --invite=XXXXXX 命令行参数（控制台输入框/一次性指定，本批每个账号都填它）
// 2) config.museInviteCodes 码池（数组，一批账号轮换填，记录各自用了哪个）
// 3) config.museInviteCode 单码（兼容旧配置）
// 都为空 → 不兑换
const normCode = (c) => String(c || '').trim().replace(/\s+/g, '').toUpperCase();
const INVITE_ARG = normCode(getArg('invite', ''));
const INVITE_POOL = [...new Set((Array.isArray(config.museInviteCodes) ? config.museInviteCodes : [])
    .map(normCode).filter(Boolean))];
const INVITE_SINGLE = normCode(config.museInviteCode);
let inviteCursor = 0;
function nextInviteCode() {
    if (INVITE_ARG) return INVITE_ARG;
    if (INVITE_POOL.length) {
        const code = INVITE_POOL[inviteCursor % INVITE_POOL.length];
        inviteCursor += 1;
        return code;
    }
    return INVITE_SINGLE;
}
function describeInviteStrategy() {
    if (INVITE_ARG) return `指定=${INVITE_ARG}`;
    if (INVITE_POOL.length) return `码池轮换 ${INVITE_POOL.length} 个（${INVITE_POOL.join(' / ')}）`;
    return INVITE_SINGLE || '未配置（跳过兑换）';
}

const log = (...args) => console.log('[Muse]', ...args);

const dumpPage = async (page, tag) => {
    for (let i = 0; i < 5; i++) {
        try {
            return await page.evaluate(() => ({
                url: location.href,
                title: document.title,
                inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                    type: i.type, name: i.name, id: i.id, placeholder: i.placeholder,
                    ariaLabel: i.getAttribute('aria-label'), autocomplete: i.autocomplete,
                })),
                buttons: Array.from(document.querySelectorAll('button, [role="button"], a.btn'))
                    .filter(b => (b.innerText || '').trim().length > 0)
                    .map(b => ({ text: (b.innerText || '').trim().substring(0, 40), disabled: b.disabled }))
                    .slice(0, 12),
                text: (document.body?.innerText || '').replace(/\s+/g, ' ').substring(0, 400),
            }));
        } catch (e) {
            log(`${tag} 页面跳转中，重试 ${i + 1}: ${e.message.substring(0, 60)}`);
            await SLEEP(4000);
        }
    }
    return null;
};

function classifyFinal(p) {
    const url = p?.url || '';
    const text = p?.text || '';
    if (/\/access/.test(url) || /waitlist|isn.t available in your country|尚未.*开放|加入等候/i.test(text)) {
        return 'region_blocked';
    }
    if (/完成账户创建|生日|birthday|create your account/i.test(text)) return 'profile_pending';
    return 'success';
}

function appendResult(record) {
    let list = [];
    try {
        if (fs.existsSync(RESULT_FILE)) list = JSON.parse(fs.readFileSync(RESULT_FILE, 'utf8'));
    } catch (_) { /* 文件损坏则重置 */ }
    if (!Array.isArray(list)) list = [];
    list.push(record);
    fs.writeFileSync(RESULT_FILE, JSON.stringify(list, null, 2), 'utf8');
}

// ---------- 绑卡（注册成功后的支付/订阅步骤，消耗制卡池） ----------

/** 等待绑卡界面出现（最多 ~50 秒）；有"跳过"按钮先点掉 */
async function waitCardForm(page, index) {
    const UI_RX = /cc-number|cc-exp|cc-csc|card number|credit card|debit card|银行卡|信用卡|储蓄卡|payment method|add a card|绑定|订阅|subscribe|free trial|付款|支付/i;
    for (let i = 0; i < 12; i++) {
        const p = await dumpPage(page, `等绑卡页${i + 1}`).catch(() => null);
        const inputHit = (p?.inputs || []).some(inp =>
            UI_RX.test(`${inp.autocomplete || ''} ${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''} ${inp.ariaLabel || ''}`));
        if (inputHit || UI_RX.test(p?.text || '')) return p;
        // 试用/引导页可能有"跳过"，先跳过继续往下走
        const clicked = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"], a'))
                .filter(b => b.offsetParent !== null);
            const skip = btns.find(b => /^(跳过|skip|以后再说|maybe later|not now|先不|暂不)/i.test((b.innerText || '').trim()));
            if (skip) { skip.click(); return (skip.innerText || '').trim(); }
            return null;
        }).catch(() => null);
        if (clicked) { log(`[${index}/${COUNT}] 点击跳过: ${clicked}`); await SLEEP(5000); continue; }
        await SLEEP(4000);
    }
    return null;
}

/** 填卡：支付 iframe（Stripe 等）内字段 + 主页面账单字段 */
async function fillCard(page, card) {
    const pickRx = (inputs) => (rx) => inputs.find(i =>
        rx.test(`${i.autocomplete || ''} ${i.name || ''} ${i.id || ''} ${i.placeholder || ''} ${i.getAttribute('aria-label') || ''}`));
    // 1) iframe 内（Stripe Elements：卡号/有效期/安全码通常都在 iframe 里）
    let iframeHit = false;
    for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
            const ok = await frame.evaluate((c) => {
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                const setVal = (el, val) => {
                    el.focus(); el.click();
                    setter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                };
                const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
                if (!inputs.length) return false;
                const pick = (rx) => inputs.find(i => rx.test(`${i.autocomplete || ''} ${i.name || ''} ${i.id || ''} ${i.placeholder || ''} ${i.getAttribute('aria-label') || ''}`));
                let hit = false;
                const num = pick(/cc-number|card.?number|卡号/i);
                const exp = pick(/cc-exp|expir|有效期/i);
                const cvc = pick(/cc-csc|cvc|cvv|安全码/i);
                if (num) { setVal(num, c.number); hit = true; }
                if (exp) { setVal(exp, c.expiry); hit = true; }
                if (cvc) { setVal(cvc, c.cvv); hit = true; }
                return hit;
            }, card);
            if (ok) iframeHit = true;
        } catch (_) { /* iframe 可能正在导航，忽略 */ }
    }
    // 2) 主页面字段（持卡人姓名 / 账单地址等）
    const mainHit = await page.evaluate(({ c, iframeHit: prior }) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const setVal = (el, val) => {
            el.focus(); el.click();
            setter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
        const pick = (rx) => inputs.find(i => rx.test(`${i.autocomplete || ''} ${i.name || ''} ${i.id || ''} ${i.placeholder || ''} ${i.getAttribute('aria-label') || ''}`));
        let hit = prior;
        const name = pick(/cc-name|cardholder|持卡人|name on card/i);
        const street = pick(/address|street|街道|地址/i);
        const city = pick(/city|城市/i);
        const state = pick(/state|省|州/i);
        const zip = pick(/postal|zip|邮编/i);
        if (name) { setVal(name, c.name); hit = true; }
        if (street) { setVal(street, c.street); hit = true; }
        if (city) { setVal(city, c.city); hit = true; }
        if (state) { setVal(state, c.state); hit = true; }
        if (zip) { setVal(zip, c.zip); hit = true; }
        return hit;
    }, { c: card, iframeHit });
    return iframeHit || mainHit;
}

/** 提交绑卡表单并判定结果：success / rejected / failed */
async function submitCardForm(page, index) {
    const clicked = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
            .filter(b => b.offsetParent !== null);
        const submit = btns.find(b => /^(订阅|subscribe|start|开始|continue|继续|确认|confirm|add card|save|支付|pay|绑定)/i.test((b.innerText || '').trim()));
        (submit || btns[btns.length - 1])?.click();
        return (submit?.innerText || '').trim() || '(点了最后一个按钮)';
    }).catch(() => null);
    if (clicked) log(`[${index}/${COUNT}] 绑卡提交: ${clicked}`);
    await SLEEP(15000);
    const p = await dumpPage(page, '绑卡后').catch(() => null);
    const text = p?.text || '';
    const url = p?.url || '';
    if (/declined|拒绝|card was declined|invalid card|payment failed|支付失败|绑卡失败|错误|error/i.test(text)) {
        return { status: 'rejected', error: text.substring(0, 120), url };
    }
    if (/home|welcome|dashboard|onboarding|订阅成功|已订阅|trial started|payment complete|绑卡成功/i.test(url + ' ' + text)) {
        return { status: 'success', url };
    }
    return { status: 'failed', error: `未确认绑卡结果: ${url} | ${text.substring(0, 80)}`, url };
}

/** 完整绑卡步骤：领卡 → 填卡 → 提交 → 归还（失败/未用到不计次，被拒/用满才消耗） */
async function runCardStep(page, index, shot) {
    const card = consumeCard();
    if (!card) {
        log(`[${index}/${COUNT}] 卡池为空，跳过绑卡（请先在控制台「银行卡池」导入）`);
        return { card: null, status: 'card_pool_empty' };
    }
    const last4 = String(card.number).slice(-4);
    log(`[${index}/${COUNT}] 领卡: ****${last4}（第 ${card.useCount + 1}/${card.maxUse} 次）`);
    try {
        const cardPage = await waitCardForm(page, index);
        if (!cardPage) {
            releaseCard(card.id, 'failed', '未检测到绑卡界面');
            log(`[${index}/${COUNT}] 未检测到绑卡界面，卡片已释放（不计次）`);
            return { card: last4, status: 'card_skipped' };
        }
        const filled = await fillCard(page, card);
        if (!filled) {
            releaseCard(card.id, 'failed', '未找到可填写的卡字段');
            log(`[${index}/${COUNT}] 未找到卡字段，卡片已释放（不计次）`);
            return { card: last4, status: 'card_skipped' };
        }
        if (shot) await shot('card-filled').catch(() => {});
        const result = await submitCardForm(page, index);
        releaseCard(card.id, result.status, result.error || '');
        log(`[${index}/${COUNT}] 绑卡结果: ${result.status}${result.error ? ' | ' + result.error : ''}`);
        return { card: last4, status: 'card_' + result.status };
    } catch (e) {
        releaseCard(card.id, 'failed', e.message);
        log(`[${index}/${COUNT}] 绑卡异常，卡片已释放（不计次）: ${e.message}`);
        return { card: last4, status: 'card_error' };
    }
}

// ---------- 邀请码兑换（注册成功后：Settings → General → Usage → Redeem invite code） ----------

/** 打开设置页并尝试定位兑换入口；返回是否看到兑换相关 UI */
async function openInviteRedeem(page) {
    for (const route of ['https://muse.ai/settings', 'https://muse.ai/settings/general']) {
        await page.goto(route, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await SLEEP(5000);
        // 先点开 "Redeem invite code" 入口（可能在 General → Usage 区，或藏在折叠面板里）
        const opened = await page.evaluate(() => {
            const rx = /redeem.*(invite|token)|invite.*code|兑换|邀请码/i;
            const els = Array.from(document.querySelectorAll('button, [role="button"], a, [role="tab"], [role="switch"]'))
                .filter(e => e.offsetParent !== null && rx.test((e.innerText || '').trim()));
            if (els.length) { els[0].click(); return (els[0].innerText || '').trim(); }
            return null;
        }).catch(() => null);
        if (opened) await SLEEP(2500);
        const hasUi = await page.evaluate(() => {
            const rx = /redeem|invite|referral|兑换|邀请/i;
            const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
            const inputHit = inputs.some(i => rx.test(`${i.placeholder || ''} ${i.getAttribute('aria-label') || ''} ${i.name || ''} ${i.id || ''}`));
            const textHit = rx.test((document.body?.innerText || '').slice(0, 4000));
            return inputHit || textHit;
        }).catch(() => false);
        if (hasUi) return route;
    }
    return null;
}

/** 兑换邀请码：code 由调用方给出（--invite 参数 / 码池轮换 / 单码）；为空则整体跳过 */
async function redeemInvite(page, index, shot, code) {
    if (!code) {
        log(`[${index}/${COUNT}] 本次未指定邀请码，跳过兑换`);
        return { code: '', status: 'skipped' };
    }
    log(`[${index}/${COUNT}] 开始兑换邀请码: ${code}`);
    try {
        const route = await openInviteRedeem(page);
        if (!route) {
            await shot('invite-entry-not-found').catch(() => {});
            log(`[${index}/${COUNT}] 设置页未找到兑换入口`);
            return { code, status: 'entry_not_found' };
        }
        // 填入邀请码输入框（只认邀请/兑换语境的输入框，找不到就明说，不瞎填）
        const filled = await page.evaluate((c) => {
            const rx = /invite|referral|redeem|兑换|邀请/i;
            const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
            const input = inputs.find(i => rx.test(`${i.placeholder || ''} ${i.getAttribute('aria-label') || ''} ${i.name || ''} ${i.id || ''}`));
            if (!input) return null;
            input.scrollIntoView({ block: 'center' });
            input.focus();
            input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, c);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return input.value;
        }, code).catch(() => null);
        if (filled !== code) {
            await shot('invite-input-not-found').catch(() => {});
            log(`[${index}/${COUNT}] 未找到邀请码输入框（filled=${filled}）`);
            return { code, status: 'input_not_found' };
        }
        await SLEEP(800);
        await shot('invite-filled');
        // 提交
        await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => b.offsetParent !== null && (b.innerText || '').trim().length > 0);
            const submit = btns.find(b => /redeem|confirm|兑换|确认|submit|apply/i.test((b.innerText || '').trim()));
            (submit || btns[btns.length - 1])?.click();
        }).catch(() => {});
        await SLEEP(6000);
        const p = await dumpPage(page, '兑换后').catch(() => null);
        const text = p?.text || '';
        if (/invalid|expired|already (used|redeemed)|used up|limit reached|错误|失败|无效|已用完|已达上限|不符合/i.test(text)) {
            await shot('invite-failed').catch(() => {});
            log(`[${index}/${COUNT}] 兑换失败: ${text.substring(0, 100)}`);
            return { code, status: 'failed', error: text.substring(0, 120) };
        }
        if (/success|succeed|redeemed|已兑换|兑换成功|additional tokens|tokens.*added|到账/i.test(text)) {
            await shot('invite-success').catch(() => {});
            log(`[${index}/${COUNT}] 兑换成功: ${code}`);
            return { code, status: 'success' };
        }
        await shot('invite-unconfirmed').catch(() => {});
        log(`[${index}/${COUNT}] 兑换结果未确认: ${text.substring(0, 100)}`);
        return { code, status: 'unconfirmed', error: text.substring(0, 120) };
    } catch (e) {
        log(`[${index}/${COUNT}] 兑换异常: ${e.message}`);
        return { code, status: 'error', error: e.message };
    }
}

async function runOne(index) {
    const proxy = config.proxyHost ? {
        host: config.proxyHost, port: config.proxyPort,
        username: config.proxyUsername, password: config.proxyPassword,
    } : null;

    // 每账号独立 profile，避免上一个账号的 Meta 会话串号
    const browserService = new BrowserService(proxy, {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        userDataDir: `browser-profile-muse-${index}`,
        incognito: true,
        locale: 'en-US',
        timezone: 'America/New_York',
    });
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

    const shot = (name) => browserService.screenshot(`muse-reg-${index}-${name}.png`).catch(() => {});
    const base = { index, mode: MODE, at: new Date().toISOString() };

    // 一号一节点：启动前先把出口切到下一个美国节点（失败则沿用当前节点，不中断）
    let node = null;
    if (rotator) {
        const r = await rotator.rotate();
        node = r.ok ? r.node : null;
        log(`[${index}/${COUNT}] 出口节点: ${r.ok ? r.node : '切换失败(' + r.status + ')，沿用当前节点'}`);
        if (r.ok) await SLEEP(3000); // 等节点切换生效再开浏览器
    }
    base.node = node; // 记录该账号使用的出口节点（null = 未轮换/切换失败）

    await browserService.launch();
    try {
        log(`[${index}/${COUNT}] 打开 ${MUSE_URL}（代理 ${proxy ? proxy.host + ':' + proxy.port : '无'}）`);
        await browserService.page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await SLEEP(8000);
        const p1 = await dumpPage(browserService.page, '注册页');
        log(`[${index}/${COUNT}] 落地页: ${p1?.url} | ${p1?.title}`);

        if (MODE === 'probe') {
            await shot('probe-landing');
            const blocked = /access|waitlist/i.test(p1?.url || '');
            appendResult({ ...base, status: blocked ? 'region_blocked' : 'reachable', finalUrl: p1?.url });
            log(`[${index}/${COUNT}] 探测结果: ${blocked ? '地区闸生效（未开放）' : '页面可达'}`);
            return blocked ? 'region_blocked' : 'reachable';
        }

        // ===== 完整注册 =====
        await mailProvider.createAddress();
        const email = mailProvider.getEmail();
        log(`[${index}/${COUNT}] 分配邮箱: ${email}`);

        const filled = await browserService.page.evaluate((mail) => {
            const input = document.querySelector(
                'input[placeholder="Mobile number or email"], input[aria-label="Mobile number or email"], input[autocomplete*="username"]'
            ) || Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(i => i.offsetParent !== null);
            if (!input) return false;
            input.scrollIntoView({ block: 'center' });
            input.focus();
            input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, mail);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return input.value;
        }, email);
        log(`[${index}/${COUNT}] 填入邮箱: ${filled === email ? 'OK' : '异常 -> ' + filled}`);
        await SLEEP(1000);
        await shot('filled');

        await browserService.page.evaluate(() => {
            const cands = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
            const byText = cands.find(b => /继续|continue|sign\s?up|register|创建|next/i.test(b.innerText || ''));
            (byText || cands[cands.length - 1])?.click();
        });
        await SLEEP(8000);

        // 轮询验证码（最多 100 秒）
        let found = null;
        for (let i = 0; i < 20; i++) {
            await SLEEP(5000);
            try {
                const mails = await mailProvider.getMailsByAddress(email, 5, 0);
                const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
                if (list.length > 0) { found = list; log(`[${index}/${COUNT}] 第 ${i + 1} 轮收到邮件`); break; }
            } catch (e) {
                log(`[${index}/${COUNT}] 收信第 ${i + 1} 轮异常: ${e.message.substring(0, 80)}`);
            }
        }
        if (!found) {
            appendResult({ ...base, email, status: 'no_code', finalUrl: '' });
            log(`[${index}/${COUNT}] 100 秒内未收到验证码，放弃该账号`);
            return 'no_code';
        }

        const code = found[0]?.code || (found[0]?.body || '').match(/\b(\d{6})\b/)?.[1];
        log(`[${index}/${COUNT}] 验证码: ${code}`);
        const filledCode = await browserService.page.evaluate((c) => {
            const input = document.querySelector(
                'input[aria-label="6-digit security code"], input[autocomplete="one-time-code"]'
            ) || Array.from(document.querySelectorAll('input:not([type="hidden"],[type="checkbox"])')).find(i => i.offsetParent !== null);
            if (!input) return false;
            input.focus();
            input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, c);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return input.value;
        }, code);
        log(`[${index}/${COUNT}] 验证码填入: ${filledCode === code ? 'OK' : '异常 -> ' + filledCode}`);
        await SLEEP(1500);
        await shot('code-filled');

        await browserService.page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
            const confirm = btns.find(b => /确认|confirm|continue|继续/i.test(b.innerText || ''));
            (confirm || btns[btns.length - 1])?.click();
        });
        await SLEEP(10000);
        const p3 = await dumpPage(browserService.page, '确认后');
        log(`[${index}/${COUNT}] 确认后: ${p3?.url}`);

        // ===== 姓名 + 生日 =====
        const isProfileStep = /完成账户创建|生日|birthday|create your account|finish/i.test(p3?.text || '')
            || (p3?.inputs || []).some(i => /given-name|family-name/.test(i.autocomplete || ''));
        if (!isProfileStep) {
            const status = classifyFinal(p3);
            appendResult({ ...base, email, status, finalUrl: p3?.url });
            log(`[${index}/${COUNT}] 未进入资料页，终态判定: ${status}（${p3?.text?.substring(0, 80)}）`);
            return status;
        }

        const { generateRandomName } = require('../src/randomIdentity');
        const [first, last] = generateRandomName().split(' ');
        log(`[${index}/${COUNT}] 随机姓名: ${first} ${last}`);
        await browserService.page.evaluate(([f, l]) => {
            const fill = (sel, val) => {
                const el = document.querySelector(sel);
                if (!el) return false;
                el.focus(); el.click();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(el, val);
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return el.value;
            };
            return [
                fill('input[autocomplete="given-name"], input[placeholder="名"], input[placeholder*="First"]', f),
                fill('input[autocomplete="family-name"], input[placeholder="姓"], input[placeholder*="Last"]', l),
            ];
        }, [first, last]);
        await SLEEP(800);

        const pickDropdown = async (triggerSource, optionSource) => {
            const opened = await browserService.page.evaluate((src) => {
                const rx = new RegExp(src);
                const btns = Array.from(document.querySelectorAll('button, [role="button"], [role="combobox"]'))
                    .filter(b => b.offsetParent !== null);
                const t = btns.find(b => rx.test((b.innerText || '').trim()));
                if (!t) return null;
                t.click();
                return (t.innerText || '').trim();
            }, triggerSource);
            await SLEEP(1200);
            const picked = await browserService.page.evaluate((src) => {
                const rx = new RegExp(src);
                const opts = Array.from(document.querySelectorAll(
                    '[role="option"], [role="listbox"] *, li, button'
                )).filter(o => o.offsetParent !== null && rx.test((o.innerText || '').trim()));
                if (!opts.length) return null;
                opts[0].click();
                return (opts[0].innerText || '').trim();
            }, optionSource);
            log(`[${index}/${COUNT}] 下拉 ${opened} -> ${picked}`);
            await SLEEP(800);
        };
        await pickDropdown('^\\d{4}$', '^1990$');
        await pickDropdown('(月|January|February|March|April|May|June|July|August|September|October|November|December)', '^(May|5\\s*月)$');
        await pickDropdown('^\\d{1,2}$', '^15$');
        await shot('profile-filled');

        await browserService.page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
            const confirm = btns.find(b => /^(确认|confirm)$/i.test((b.innerText || '').trim()));
            (confirm || btns[btns.length - 1])?.click();
        });
        log(`[${index}/${COUNT}] 已点最终确认，等待终态...`);
        await SLEEP(12000);
        const p4 = await dumpPage(browserService.page, '终态');
        const status = classifyFinal(p4);
        await shot('final');
        // 注册成功才走后续步骤（地区闸/资料页未完都不碰）
        let inviteStep = null;
        let cardStep = null;
        if (status === 'success') {
            // 48 小时兑换窗从建号即开始：先兑邀请码（想填哪个填哪个），再走绑卡
            inviteStep = await redeemInvite(browserService.page, index, shot, nextInviteCode());
            cardStep = await runCardStep(browserService.page, index, shot);
        }
        appendResult({ ...base, email, status, finalUrl: p4?.url, invite: inviteStep, card: cardStep });
        log(`[${index}/${COUNT}] 终态: ${status} | ${p4?.url}${inviteStep ? ` | 邀请码: ${inviteStep.status}` : ''}${cardStep ? ` | 绑卡: ${cardStep.status}` : ''} | ${p4?.text?.substring(0, 100)}`);
        return status;
    } finally {
        await browserService.close().catch(() => {});
    }
}

(async () => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    log(`模式=${MODE}，数量=${COUNT}，邮箱后端=${config.mailProvider}，邀请码=${describeInviteStrategy()}，结果文件=${RESULT_FILE}`);

    // 代理轮换器（本机 Clash 多节点，一号一节点）；不可用时退化为单节点
    let rotator = null;
    try {
        rotator = ProxyRotator.fromConfig(config);
        if (rotator) {
            await rotator.syncCursor();
            log(`代理轮换已启用: ${rotator.nodes.length} 个美国节点，分组=${rotator.group}`);
        }
    } catch (e) {
        log('代理轮换初始化失败，使用单节点: ' + e.message);
    }

    const tally = {};
    for (let i = 1; i <= COUNT; i++) {
        try {
            const status = await runOne(i);
            tally[status] = (tally[status] || 0) + 1;
        } catch (e) {
            tally.error = (tally.error || 0) + 1;
            appendResult({ index: i, mode: MODE, status: 'error', error: String(e.message || e).substring(0, 300), at: new Date().toISOString() });
            log(`[${i}/${COUNT}] 异常: ${e.message}`);
        }
    }
    log(`全部完成: ${JSON.stringify(tally)}`);
    process.exit(0);
})().catch((e) => {
    console.error(`[Muse] 失败: ${e.stack?.substring(0, 500) || e.message}`);
    process.exit(1);
});

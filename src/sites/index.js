/**
 * 站点适配编排层（通用控制台·站点适配层）
 *
 * 设计：一个站点 = 一份声明式 adapter（入口 / locale / 步骤序列 / 选择器 / 失败语料 / 资源需求）。
 *      引擎 = 通用步骤库（openPage → claimEmail → submitEmail → waitOtp → fillOtp →
 *             fillProfile → bindCard → redeemInvite → finalJudge），每个步骤是从 muse-register.js
 *             提炼出的可复用原语，靠 ctx 驱动，纯函数式。
 *
 * 新增站点 = 写一份 adapter（声明式），引擎复用，不必再为每家网站重写一套流程 → 通用控制台。
 *
 * ⚠ 增量骨架：与 muse-register.js 的 runOne（Meta 生产路径）并存；
 *   runOne 仍是 Meta 实际生产入口，本引擎用于「任何网站」扩展，待端到端验证后逐步接管。
 */
const { moveMouseHuman, naturalDelay, fidgetHuman, humanScroll } = require('../humanizer');
const { SupplyChain } = require('../supplyChain');

const REGISTRY = new Map();
function registerSite(adapter) { REGISTRY.set(adapter.id, adapter); return adapter; }
function getSite(id) { return REGISTRY.get(id); }
function listSites() { return [...REGISTRY.keys()]; }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

// ---------- 通用交互原语（自包含，复用 humanizer 的真实鼠标轨迹） ----------
async function visibleHandle(page, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    for (const sel of list) {
        const h = await page.evaluateHandle((s) => {
            const all = Array.from(document.querySelectorAll(s));
            const vis = all.filter((n) => {
                if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                const r = n.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return false;
                const cs = getComputedStyle(n);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && !n.disabled;
            });
            return vis[0] || all[0] || null;
        }, sel).catch(() => null);
        const el = h && h.asElement ? h.asElement() : null;
        if (el) return el;
    }
    return null;
}

async function typeInto(page, selectors, text) {
    const el = await visibleHandle(page, selectors);
    if (!el) return { ok: false };
    await moveMouseHuman(page, ...(await el.boundingBox().then(b => [b.x + b.width / 2, b.y + b.height / 2]).catch(() => [0, 0])));
    await el.click({ delay: 30 }).catch(() => {});
    await sleep(naturalDelay(150, 380));
    await page.keyboard.down('Control').catch(() => {});
    await page.keyboard.press('KeyA').catch(() => {});
    await page.keyboard.up('Control').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await page.keyboard.type(String(text), { delay: naturalDelay(70, 160) });
    const value = await el.evaluate((e) => e.value).catch(() => '');
    return { ok: value === String(text), value };
}

async function clickByText(page, rx) {
    const handles = await page.$$('button, [role="button"]').catch(() => []);
    for (const h of handles) {
        const info = await h.evaluate((e) => ({ text: (e.innerText || '').trim(), visible: !!e.offsetParent && !e.disabled })).catch(() => null);
        if (info && info.visible && info.text && rx.test(info.text)) {
            const box = await h.boundingBox().catch(() => null);
            if (box) { await moveMouseHuman(page, box.x + box.width / 2, box.y + box.height / 2); }
            await h.click().catch(() => {});
            return info.text;
        }
    }
    return '';
}

// ---------- 通用步骤库 ----------
const STEPS = {
    async openPage(ctx) {
        const { BrowserService } = require('../browserService');
        const proxy = await ctx.supply.acquireProxy();
        ctx.proxy = proxy;
        const opts = {
            useChrome: ctx.config.useChrome,
            chromePath: ctx.config.chromePath,
            incognito: true,
            locale: ctx.adapter.locale || 'en-US',
            timezone: ctx.adapter.timezone || 'America/New_York',
            userDataDir: `browser-profile-${ctx.adapter.id}-${Date.now()}`,
        };
        const bs = new BrowserService(proxy && proxy.ok ? { host: String(proxy.node).split(':')[0], port: parseInt(String(proxy.node).split(':')[1] || '0', 10) || undefined } : null, opts);
        await bs.launch();
        ctx.browserService = bs;
        ctx.page = bs.page;
        await ctx.page.goto(ctx.adapter.baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await sleep(8000);
        ctx.log('打开 ' + ctx.adapter.baseUrl + '（代理 ' + (proxy && proxy.node) + '）');
        return { stop: false };
    },

    async claimEmail(ctx) {
        const handle = await ctx.supply.acquireEmail(ctx.adapter.emailProvider);
        ctx.emailHandle = handle;
        ctx.account.email = handle.email;
        ctx.account.emailTrust = handle.trust;
        ctx.log('分配邮箱: ' + handle.email + '（trust=' + handle.trust + '）');
        return { stop: false };
    },

    async submitEmail(ctx) {
        await fidgetHuman(ctx.page, { moves: 2 });
        const typed = await typeInto(ctx.page, ctx.adapter.emailSelectors, ctx.account.email);
        if (!typed.ok) { ctx.log('邮箱填入异常'); }
        await sleep(naturalDelay(600, 1200));
        const hit = await clickByText(ctx.page, ctx.adapter.continueRx || /continue|sign\s?up|register|next|继续/i);
        if (!hit) { await ctx.page.evaluate(() => { const b = Array.from(document.querySelectorAll('button,[role="button"]')).filter(x => (x.innerText || '').trim() && x.offsetParent !== null); (b[b.length - 1] || {}).click && b[b.length - 1].click(); }).catch(() => {}); }
        await sleep(8000);
        return { stop: false };
    },

    async waitOtp(ctx) {
        if (ctx.adapter.manualOtp) {
            ctx.log('手动模式：请在浏览器输入验证码（最多 6 分钟）');
            const deadline = Date.now() + 6 * 60 * 1000;
            while (Date.now() < deadline) {
                await sleep(5000);
                const txt = await ctx.page.evaluate(() => document.body.innerText).catch(() => '');
                if (ctx.adapter.profileRx.test(txt)) return { stop: false };
            }
            return { stop: true, status: 'no_code' };
        }
        let found = null;
        for (let i = 0; i < 20; i += 1) {
            await sleep(5000);
            try {
                const list = await ctx.emailHandle.checkInbox(5, 0);
                if (list && list.length) { found = list; break; }
            } catch (e) { ctx.log('收信异常: ' + e.message); }
        }
        if (!found) {
            await ctx.emailHandle.release();
            return { stop: true, status: 'no_code' };
        }
        ctx.account.code = found[0] && (found[0].code || (found[0].body || '').match(/\b(\d{6})\b/)?.[1]);
        ctx.log('验证码: ' + ctx.account.code);
        return { stop: false };
    },

    async fillOtp(ctx) {
        const typed = await typeInto(ctx.page, ctx.adapter.otpSelectors, ctx.account.code);
        if (!typed.ok) ctx.log('验证码填入异常');
        await sleep(naturalDelay(800, 1600));
        return { stop: false };
    },

    async fillProfile(ctx) {
        const txt = await ctx.page.evaluate(() => document.body.innerText).catch(() => '');
        if (!ctx.adapter.profileRx.test(txt)) {
            return { stop: true, status: 'not_profile_step' };
        }
        const { generateRandomName, generateBirthday } = require('../randomIdentity');
        const [first, last] = generateRandomName().split(' ');
        const bday = generateBirthday();
        ctx.account.first = first; ctx.account.last = last; ctx.account.birthday = bday;
        await typeInto(ctx.page, ctx.adapter.nameSelectors, `${first} ${last}`).catch(() => {});
        // 生日：combobox / select 由 adapter 指定处理钩子
        if (ctx.adapter.fillBirthday) { await ctx.adapter.fillBirthday(ctx.page, bday); }
        await sleep(naturalDelay(800, 1600));
        return { stop: false };
    },

    async bindCard(ctx) {
        if (!ctx.adapter.cardStep) return { stop: false };
        const cardHandle = ctx.supply.acquireCard();
        if (!cardHandle) { ctx.log('卡池为空，跳过绑卡'); return { stop: false }; }
        const card = cardHandle.card;
        // 现找现填（Stripe iframe 重渲染会让句柄失效）
        for (const field of ['number', 'expiry', 'cvv', 'name', 'zip']) {
            const sel = ctx.adapter.cardStep[field + 'Selectors'];
            if (sel) await typeInto(ctx.page, sel, card[field]).catch(() => {});
        }
        await clickByText(ctx.page, ctx.adapter.cardStep.submitRx || /subscribe|start|continue|pay|绑定|确认/i);
        await sleep(90000); // 等 Stripe 回执
        const txt = await ctx.page.evaluate(() => document.body.innerText).catch(() => '');
        const failRx = ctx.adapter.cardStep.failRx || /declined|failed|invalid|expired/i;
        if (failRx.test(txt)) { cardHandle.release('rejected', txt.slice(0, 120)); return { stop: true, status: 'card_rejected' }; }
        cardHandle.release('success');
        return { stop: false };
    },

    async redeemInvite(ctx) {
        if (!ctx.adapter.redeem) return { stop: false };
        try { await ctx.adapter.redeem(ctx.page, ctx.config); } catch (e) { ctx.log('兑换邀请码异常: ' + e.message); }
        return { stop: false };
    },

    async finalJudge(ctx) {
        const txt = await ctx.page.evaluate(() => document.body.innerText).catch(() => '');
        const url = ctx.page.url();
        const regionRx = ctx.adapter.regionBlockedRx || /access|waitlist/i;
        const rejectRx = ctx.adapter.accountRejectedRx || /information you provided|not able to create/i;
        let status = 'success';
        if (regionRx.test(url) || regionRx.test(txt)) status = 'region_blocked';
        else if (rejectRx.test(txt)) status = 'account_rejected';
        ctx.account.status = status;
        ctx.log('终态判定: ' + status);
        return { stop: true, status };
    },
};

/**
 * 运行一个站点：按 adapter.steps 顺序跑通用步骤库，全程用 humanizer + supplyChain。
 * 返回账户记录（含 email / status 等）。浏览器由 openPage 步骤负责开启。
 */
async function runSite(siteId, opts = {}) {
    const adapter = getSite(siteId);
    if (!adapter) throw new Error('未知站点: ' + siteId);
    const ctx = {
        adapter,
        opts,
        config: require('../config'),
        supply: new SupplyChain(),
        account: { at: new Date().toISOString(), site: siteId },
        log: (...a) => console.log(`[${siteId}]`, ...a),
    };
    try {
        for (const stepName of (adapter.steps || [])) {
            const fn = STEPS[stepName];
            if (!fn) { ctx.log('跳过未知步骤: ' + stepName); continue; }
            const res = await fn(ctx);
            if (res && res.stop) { ctx.account.status = res.status || ctx.account.status; break; }
        }
    } finally {
        if (ctx.emailHandle && ctx.account.status !== 'no_code') { try { await ctx.emailHandle.release(); } catch (_) { /* ignore */ } }
        if (ctx.browserService && ctx.browserService.close) { try { await ctx.browserService.close(); } catch (_) { /* ignore */ } }
    }
    return ctx.account;
}

module.exports = { registerSite, getSite, listSites, runSite, STEPS };

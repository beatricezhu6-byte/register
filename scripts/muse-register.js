/**
 * Muse（Meta Muse）注册器（生产版，由 probe-muse.js 流程化而来）
 * 流程：opcinbox 临时邮箱 → 6 位验证码 → 姓名生日 → 终态判定（地区闸 / 成功）
 * 用法：node scripts/muse-register.js --count=1 --mode=full|probe
 *   full  = 完整注册（消耗邮箱，落 muse-accounts.json）
 *   probe = 仅探测页面（不消耗邮箱，验证出口 IP 是否过地区闸）
 * 地区伪装：en-US + America/New_York（BrowserService locale/timezone，见 src/browserService.js）
 * 已知限制：机房出口 IP 会被 Meta 地区闸拦（muse.ai/access 等候名单），需美国住宅 IP
 */
const fs = require('fs');
const path = require('path');
const { BrowserService } = require('../src/browserService');
const { MailProvider } = require('../src/mailProvider');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const MUSE_URL = 'https://muse.ai/join';
const RESULT_FILE = path.resolve(__dirname, '..', 'muse-accounts.json');
const SHOT_DIR = path.resolve(__dirname, '..', 'debug-screenshots');

// ---------- 参数解析 ----------
function getArg(name, def) {
    const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(`--${name}=`.length) : def;
}
const COUNT = Math.max(1, Math.min(100, parseInt(getArg('count', '1'), 10) || 1));
const MODE = getArg('mode', 'full') === 'probe' ? 'probe' : 'full';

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
        appendResult({ ...base, email, status, finalUrl: p4?.url });
        log(`[${index}/${COUNT}] 终态: ${status} | ${p4?.url} | ${p4?.text?.substring(0, 100)}`);
        return status;
    } finally {
        await browserService.close().catch(() => {});
    }
}

(async () => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    log(`模式=${MODE}，数量=${COUNT}，邮箱后端=${config.mailProvider}，结果文件=${RESULT_FILE}`);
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

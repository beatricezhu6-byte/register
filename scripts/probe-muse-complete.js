/**
 * 探针4：抓 Muse「完成资料」API 端点（2026-10-27）
 *
 * 背景：API 直注册探明 confirm-otp 后新账号返回 completion_required + requires_name，
 * 还差姓名/生日（可能还有 TOS Confirm）才能拿到 token。本探针用真浏览器走流程，
 * 通过 CDP 网络拦截抓所有 /api/ 请求，定位「提交姓名生日」的端点与报文格式。
 *
 * 运行：node scripts/probe-muse-complete.js
 */
const fs = require('fs');
const path = require('path');
const { BrowserService } = require('../src/browserService');
const { MailProvider } = require('../src/mailProvider');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const MUSE_URL = 'https://muse.ai/join';
const OUT = path.resolve(__dirname, '..', 'probe-complete-result.json');
const captured = [];
const log = (...a) => console.log('[探针4]', ...a);

(async () => {
    const proxy = config.proxyHost ? {
        host: config.proxyHost, port: config.proxyPort,
        username: config.proxyUsername, password: config.proxyPassword,
    } : null;

    const browserService = new BrowserService(proxy, {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        userDataDir: 'browser-profile-muse-complete',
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

    await browserService.launch();
    const page = browserService.page;
    const client = await page.target().createCDPSession();

    // ---------- CDP 网络拦截：抓所有 /api/ 请求与响应 ----------
    await client.send('Network.enable');
    client.on('Network.requestWillBeSent', (e) => {
        const url = e.request.url || '';
        if (/\/api\//.test(url) && e.request.method === 'POST') {
            captured.push({ phase: 'request', url, method: 'POST', postData: (e.request.postData || '').slice(0, 800) });
            log(`→ POST ${url} ${(e.request.postData || '').slice(0, 150)}`);
        }
    });
    client.on('Network.responseReceived', async (e) => {
        const url = e.response.url || '';
        if (/\/api\//.test(url)) {
            let body = '';
            try { body = (await client.send('Network.getResponseBody', { requestId: e.requestId }).catch(() => ({}))).body || ''; } catch { /* 忽略 */ }
            captured.push({ phase: 'response', url, status: e.response.status, body: body.slice(0, 800) });
            log(`← ${e.response.status} ${url} ${body.slice(0, 120)}`);
        }
    });

    const dump = async (tag) => page.evaluate(() => ({
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || '').replace(/\s+/g, ' ').substring(0, 300),
    })).catch(() => null);

    try {
        // ---------- 1) 邮箱 + 注册页 ----------
        const created = await mailProvider.createAddress();
        const email = created?.address || created?.email || String(created || '');
        log('邮箱:', email);

        await page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await SLEEP(6000);
        await dump('landing');

        // ---------- 2) 填邮箱提交（复刻生产版逻辑：英文 placeholder + 等待 + 按钮） ----------
        const filled = await page.evaluate((em) => {
            const input = document.querySelector(
                'input[placeholder="Mobile number or email"], input[aria-label="Mobile number or email"], input[autocomplete*="username"]'
            ) || Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(i => i.offsetParent !== null);
            if (!input) return false;
            input.scrollIntoView({ block: 'center' });
            input.focus(); input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, em);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return input.value;
        }, email);
        log('填邮箱:', filled === email ? 'OK' : `异常 ${filled}`);
        await SLEEP(1500);
        // 点击（带重试：按钮可能刚 disabled，等 React 更新）
        for (let attempt = 0; attempt < 3; attempt++) {
            const clicked = await page.evaluate(() => {
                const cands = Array.from(document.querySelectorAll('button, [role="button"]'))
                    .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null && !b.disabled);
                const byText = cands.find(b => /继续|continue|sign\s?up|register|创建|next/i.test(b.innerText || ''));
                const target = byText || cands[cands.length - 1];
                if (!target) return null;
                target.click();
                return (target.innerText || '').trim().slice(0, 40);
            });
            log(`第 ${attempt + 1} 次点击按钮: ${clicked}`);
            await SLEEP(6000);
            // 检查是否进入 OTP 态（出现验证码输入框）
            const inOtp = await page.evaluate(() => {
                const boxes = document.querySelectorAll('input[inputmode="numeric"], input[maxlength="1"], input[autocomplete="one-time-code"]');
                const body = (document.body?.innerText || '').toLowerCase();
                return boxes.length > 0 || /code|验证码|we sent/.test(body);
            }).catch(() => false);
            if (inOtp) { log('已进入验证码态'); break; }
            const d = await dump(`submit-retry-${attempt}`);
            log(`未进入验证码态，页面: ${d?.text?.slice(0, 100)}`);
        }

        // ---------- 3) 等 OTP 填入 ----------
        let otp = '';
        for (let i = 0; i < 24; i++) {
            await SLEEP(5000);
            const mails = await mailProvider.getMailsByAddress(email, 5, 0).catch(() => []);
            const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
            if (list.length > 0) {
                otp = list[0]?.code || (list[0]?.body || '').match(/\b(\d{6})\b/)?.[1] || '';
                if (otp) break;
            }
        }
        if (!otp) throw new Error('未收到 OTP');
        log('OTP:', otp);
        await page.evaluate((c) => {
            const input = document.querySelector('input[aria-label="6-digit security code"], input[autocomplete="one-time-code"]')
                || Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(i => i.offsetParent !== null);
            if (!input) return;
            input.focus(); input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, c);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        }, otp);
        await SLEEP(2000);
        await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => (b.innerText || '').trim() && b.offsetParent !== null);
            (btns.find(b => /确认|confirm|继续|continue/i.test(b.innerText)) || btns[btns.length - 1])?.click();
        });
        await SLEEP(8000);
        await dump('after-otp');

        // ---------- 4) TOS/Confirm 页（若有）：点 Confirm ----------
        for (let round = 0; round < 2; round++) {
            const d = await dump(`confirm-round-${round}`);
            if (d && /confirm|agree|terms|confirm your|create/i.test(d.text || '')) {
                log(`发现 Confirm 页: ${d.text?.slice(0, 120)}`);
                await page.evaluate(() => {
                    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => (b.innerText || '').trim() && b.offsetParent !== null);
                    (btns.find(b => /confirm|agree|创建|确认|continue/i.test(b.innerText)) || btns[btns.length - 1])?.click();
                });
                await SLEEP(6000);
            }
        }

        // ---------- 5) 姓名生日页：dump 结构 ----------
        const nameDump = await page.evaluate(() => ({
            url: location.href,
            text: (document.body?.innerText || '').replace(/\s+/g, ' ').substring(0, 400),
            inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                type: i.type, name: i.name, id: i.id, placeholder: i.placeholder,
                ariaLabel: i.getAttribute('aria-label'), autocomplete: i.autocomplete,
            })),
            selects: Array.from(document.querySelectorAll('[role="combobox"], [role="listbox"], button[aria-haspopup]')).map(b => ({
                text: (b.innerText || '').trim().slice(0, 40), aria: b.getAttribute('aria-label'),
            })),
            buttons: Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => (b.innerText || '').trim() && b.offsetParent !== null)
                .map(b => ({ text: (b.innerText || '').trim().slice(0, 40), disabled: b.disabled })),
        })).catch(() => null);
        log('姓名页 dump:', JSON.stringify(nameDump)?.slice(0, 1200));

        // ---------- 6) 填姓名 + 生日（复用 probe-muse 验证过的交互） ----------
        await page.evaluate(() => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            const byName = (n) => document.querySelector(`input[autocomplete="${n}"]`) || document.querySelector(`input[name="${n}"]`);
            const first = byName('given-name'), last = byName('family-name');
            if (first) { first.focus(); setter.call(first, 'James'); first.dispatchEvent(new Event('input', { bubbles: true })); }
            if (last) { last.focus(); setter.call(last, 'Wilson'); last.dispatchEvent(new Event('input', { bubbles: true })); }
        });
        // 生日下拉：按钮式（aria-label: Month/Day/Year），选 1995-05-15（18+）
        for (const [aria, value] of [['Year', '1995'], ['Month', 'May'], ['Day', '15']]) {
            try {
                const trigger = await page.$(`[aria-label="${aria}"]`);
                if (!trigger) { log(`生日触发器 ${aria} 未找到`); continue; }
                await trigger.click();
                await SLEEP(1200);
                const picked = await page.evaluate((v) => {
                    const opts = Array.from(document.querySelectorAll('[role="option"], li, button, [role="menuitem"]'))
                        .filter(o => o.offsetParent !== null && (o.innerText || '').trim() === v);
                    if (!opts.length) return false;
                    opts[0].click();
                    return true;
                }, value);
                log(`生日 ${aria} → ${value}: ${picked ? 'OK' : '选项未找到'}`);
                await SLEEP(1000);
            } catch (e) { log(`生日 ${aria} 异常: ${e.message}`); }
        }
        await SLEEP(1000);
        // 点确认（抓它发的 API）
        const beforeCount = captured.length;
        await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => (b.innerText || '').trim() && b.offsetParent !== null && !b.disabled);
            (btns.find(b => /确认|confirm|next|继续|complete/i.test(b.innerText)) || btns[btns.length - 1])?.click();
        });
        log(`已点确认，等待观察 API（此前已抓 ${beforeCount} 条）...`);
        await SLEEP(10000);
        const afterDump = await dump('after-name-submit');
        log('提交后:', JSON.stringify(afterDump)?.slice(0, 300));

        fs.writeFileSync(OUT, JSON.stringify({ email, nameDump, afterDump, captured }, null, 2));
        log(`抓包完成，共 ${captured.length} 条，结果: ${OUT}`);
    } catch (e) {
        log('异常:', e.message);
        fs.writeFileSync(OUT, JSON.stringify({ error: e.message, captured }, null, 2));
    } finally {
        await browserService.close?.().catch(() => {});
    }
})();

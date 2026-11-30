/**
 * 探针3：摸清 muse.ai（Meta Muse）注册流程
 * 1. 代理启动独立 profile 浏览器 → 打开 muse.ai/join
 * 2. dump 页面结构（输入框/按钮/可见文案）
 * 3. 分配 opcinbox 临时邮箱填入并提交
 * 4. dump 提交后页面（验证码页？地区拦截？）
 * 5. 轮询邮箱收取验证码邮件，dump 邮件原文
 * 运行：node scripts/probe-muse.js
 */
const fs = require('fs');
const path = require('path');
const { BrowserService } = require('../src/browserService');
const { MailProvider } = require('../src/mailProvider');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const MUSE_URL = 'https://muse.ai/join';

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
            console.log(`[探针3] ${tag} 页面跳转中，重试 ${i + 1}: ${e.message.substring(0, 60)}`);
            await SLEEP(4000);
        }
    }
    return null;
};

const pretty = (obj) => JSON.stringify(obj, null, 1);

(async () => {
    const proxy = config.proxyHost ? {
        host: config.proxyHost,
        port: config.proxyPort,
        username: config.proxyUsername,
        password: config.proxyPassword,
    } : null;
    console.log(`[探针3] 代理: ${proxy ? proxy.host + ':' + proxy.port : '无'} | 邮箱后端: ${config.mailProvider}`);

    const shotDir = path.resolve(__dirname, '..', 'debug-screenshots');
    fs.mkdirSync(shotDir, { recursive: true });

    // 独立 profile，避免污染 ChatGPT 主 profile
    // 地区伪装：美式环境（en-US + 美东时区），应对 muse.ai 地区闸（锁美加）
    const userDataDir = 'browser-profile-muse';
    const browserService = new BrowserService(proxy, {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        userDataDir,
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
    try {
        // ===== 第 1 步：打开注册页 =====
        console.log(`[探针3] 打开 ${MUSE_URL} ...`);
        await browserService.page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await SLEEP(8000); // 等 CF 挑战和 SPA 渲染
        const p1 = await dumpPage(browserService.page, '注册页');
        console.log('[探针3] ===== 注册页结构 =====');
        console.log(`[探针3] URL: ${p1?.url}`);
        console.log(`[探针3] 标题: ${p1?.title}`);
        console.log(`[探针3] 输入框: ${pretty(p1?.inputs)}`);
        console.log(`[探针3] 按钮: ${pretty(p1?.buttons)}`);
        console.log(`[探针3] 页面文字: ${p1?.text}`);
        await browserService.screenshot('probe3-muse-landing.png').catch(e => console.log('截图失败: ' + e.message));

        // ===== 第 2 步：分配邮箱并填入 =====
        console.log('[探针3] 分配 opcinbox 邮箱...');
        await mailProvider.createAddress();
        const email = mailProvider.getEmail();
        console.log(`[探针3] 邮箱: ${email}`);

        const emailInput = await browserService.page.evaluate(() => {
            const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
            const vis = inputs.find(i => i.offsetParent !== null);
            return vis ? { type: vis.type, name: vis.name, id: vis.id, placeholder: vis.placeholder } : null;
        });
        console.log(`[探针3] 目标输入框: ${pretty(emailInput)}`);

        if (emailInput) {
            // 注意：muse.ai 输入框无 id/name/type 属性，用 placeholder/aria-label 定位
            // React 受控输入必须用原生 value setter + input/change 事件，否则 React 不认
            const filled = await browserService.page.evaluate((email) => {
                const input = document.querySelector(
                    'input[placeholder="手机号或邮箱"], input[aria-label="手机号或邮箱"], input[autocomplete*="username"]'
                ) || Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(i => i.offsetParent !== null);
                if (!input) return false;
                input.scrollIntoView({ block: 'center' });
                input.focus();
                input.click();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, email);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return input.value;
            }, email);
            console.log(`[探针3] 填入结果: ${filled === email ? 'OK' : '异常 -> ' + filled}`);
            await SLEEP(1000);
            await browserService.screenshot('probe3-muse-filled.png').catch(() => {});
            console.log('[探针3] 邮箱已填入，截图存档');

            // ===== 第 3 步：提交 =====
            const btn = await browserService.page.evaluate(() => {
                const cands = Array.from(document.querySelectorAll('button, [role="button"]'))
                    .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                const byText = cands.find(b => /继续|continue|sign\s?up|register|创建|next/i.test(b.innerText || ''));
                const target = byText || cands[cands.length - 1];
                return target ? { text: (target.innerText || '').trim().substring(0, 40) } : null;
            });
            console.log(`[探针3] 点击按钮: ${pretty(btn)}`);
            if (btn) {
                await browserService.page.evaluate(() => {
                    const cands = Array.from(document.querySelectorAll('button, [role="button"]'))
                        .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                    const byText = cands.find(b => /继续|continue|sign\s?up|register|创建|next/i.test(b.innerText || ''));
                    (byText || cands[cands.length - 1]).click();
                });
                await SLEEP(8000);
                const p2 = await dumpPage(browserService.page, '提交后');
                console.log('[探针3] ===== 提交后页面 =====');
                console.log(`[探针3] URL: ${p2?.url}`);
                console.log(`[探针3] 标题: ${p2?.title}`);
                console.log(`[探针3] 输入框: ${pretty(p2?.inputs)}`);
                console.log(`[探针3] 按钮: ${pretty(p2?.buttons)}`);
                console.log(`[探针3] 页面文字: ${p2?.text}`);
                await browserService.screenshot('probe3-muse-after-submit.png').catch(() => {});

                // ===== 第 4 步：轮询邮箱收验证码 =====
                console.log('[探针3] 开始轮询邮箱（最多 100 秒）...');
                let found = null;
                for (let i = 0; i < 20; i++) {
                    await SLEEP(5000);
                    try {
                        const mails = await mailProvider.getMailsByAddress(email, 5, 0);
                        const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
                        if (list.length > 0) {
                            found = list;
                            console.log(`[探针3] 第 ${i + 1} 轮收到 ${list.length} 封邮件`);
                            break;
                        }
                    } catch (e) {
                        console.log(`[探针3] 收信第 ${i + 1}轮异常: ${e.message.substring(0, 80)}`);
                    }
                }
                if (found) {
                    console.log('[探针3] ===== 邮件原文 =====');
                    console.log(pretty(found).substring(0, 3000));

                    // ===== 第 5 步：填验证码 + 点确认，看后续页面 =====
                    const code = found[0]?.code || (found[0]?.body || '').match(/\b(\d{6})\b/)?.[1];
                    console.log(`[探针3] 提取验证码: ${code}`);
                    if (code) {
                        const filledCode = await browserService.page.evaluate((c) => {
                            const input = document.querySelector(
                                'input[aria-label="6 位数安全码"], input[autocomplete="one-time-code"]'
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
                        console.log(`[探针3] 验证码填入: ${filledCode === code ? 'OK' : '异常 -> ' + filledCode}`);
                        await SLEEP(1500);
                        await browserService.screenshot('probe3-muse-code-filled.png').catch(() => {});

                        await browserService.page.evaluate(() => {
                            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                                .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                            const confirm = btns.find(b => /确认|confirm|continue|继续/i.test(b.innerText || ''));
                            (confirm || btns[btns.length - 1])?.click();
                        });
                        console.log('[探针3] 已点确认，等待后续页面...');
                        await SLEEP(10000);
                        const p3 = await dumpPage(browserService.page, '确认后');
                        console.log('[探针3] ===== 确认后页面 =====');
                        console.log(`[探针3] URL: ${p3?.url}`);
                        console.log(`[探针3] 标题: ${p3?.title}`);
                        console.log(`[探针3] 输入框: ${pretty(p3?.inputs)}`);
                        console.log(`[探针3] 按钮: ${pretty(p3?.buttons)}`);
                        console.log(`[探针3] 页面文字: ${p3?.text}`);
                        await browserService.screenshot('probe3-muse-after-confirm.png').catch(() => {});

                        // ===== 第 6 步：姓名 + 生日 + 确认（完成账户创建）=====
                        if (/完成账户创建|生日|birthday|create your account|finish/i.test(p3?.text || '') || (p3?.inputs || []).some(i => /given-name|family-name/.test(i.autocomplete || ''))) {
                            console.log('[探针3] 进入「完成账户创建」步骤');
                            const { generateRandomName } = require('../src/randomIdentity');
                            const [first, last] = generateRandomName().split(' ');
                            console.log(`[探针3] 随机姓名: ${first} ${last}`);

                            // 填名/姓（React 原生 setter）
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
                                    fill('input[autocomplete="given-name"], input[placeholder="名"]', f),
                                    fill('input[autocomplete="family-name"], input[placeholder="姓"]', l),
                                ];
                            }, [first, last]);
                            await SLEEP(800);

                            // 生日下拉：年 1990 / 月 5 / 日 15（正则传 source 字符串，浏览器内重建）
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
                                console.log(`[探针3] 打开下拉: ${opened}`);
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
                                console.log(`[探针3] 选中: ${picked}`);
                                await SLEEP(800);
                            };
                            await pickDropdown('^\\d{4}$', '^1990$');
                            // 月份下拉双语匹配：英文界面显示 January~December，中文界面显示 X月
                            await pickDropdown('(月|January|February|March|April|May|June|July|August|September|October|November|December)', '^(May|5\\s*月)$');
                            await pickDropdown('^\\d{1,2}$', '^15$');
                            await browserService.screenshot('probe3-muse-profile-filled.png').catch(() => {});

                            await browserService.page.evaluate(() => {
                                const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                                    .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                                const confirm = btns.find(b => /^(确认|confirm)$/i.test((b.innerText || '').trim()));
                                (confirm || btns[btns.length - 1])?.click();
                            });
                            console.log('[探针3] 已点最终确认，等待终态...');
                            await SLEEP(12000);
                            const p4 = await dumpPage(browserService.page, '终态');
                            console.log('[探针3] ===== 终态页面 =====');
                            console.log(`[探针3] URL: ${p4?.url}`);
                            console.log(`[探针3] 标题: ${p4?.title}`);
                            console.log(`[探针3] 输入框: ${pretty(p4?.inputs)}`);
                            console.log(`[探针3] 按钮: ${pretty(p4?.buttons)}`);
                            console.log(`[探针3] 页面文字: ${p4?.text}`);
                            await browserService.screenshot('probe3-muse-final.png').catch(() => {});
                        }
                    }
                } else {
                    console.log('[探针3] 100 秒内未收到邮件');
                }
            }
        }
        console.log('[探针3] 完成。保持浏览器打开 60 秒供查看...');
        await SLEEP(60000);
    } finally {
        await browserService.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => {
    console.error(`[探针3] 失败: ${e.stack?.substring(0, 500) || e.message}`);
    process.exit(1);
});

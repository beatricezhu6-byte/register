/**
 * 探针2：确认「注册页」的正确打开方式
 * 1. 访 authorize URL（建立 OAuth 交易）→ 落登录页
 * 2. 抓登录页「还没有账户？请注册」链接的真实 href
 * 3. 再跳 create-account，看是否直接渲染注册表单
 * 运行：node scripts/probe-signup-entry.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { BrowserService } = require('../src/browserService');
const { OAuthService } = require('../src/oauthService');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    const proxy = config.proxyHost ? {
        host: config.proxyHost,
        port: config.proxyPort,
        username: config.proxyUsername,
        password: config.proxyPassword,
    } : null;

    // 用标准 profile（与实跑一致，带历史 cookie）
    const userDataDir = config.browserUserDataDir;

    const browserService = new BrowserService(proxy, {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        userDataDir,
    });
    const oauthService = new OAuthService({ proxy });
    oauthService.regeneratePKCE();

    const dumpPage = async (tag) => {
        for (let i = 0; i < 5; i++) {
            try {
                return await browserService.page.evaluate(() => ({
                    url: location.href,
                    title: document.title,
                    hasEmailInput: !!document.querySelector('input[type="email"], input[name="email"]'),
                    inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                        type: i.type, name: i.name, placeholder: i.placeholder,
                    })),
                    text: (document.body?.innerText || '').substring(0, 200),
                }));
            } catch (e) {
                console.log(`[探针2] ${tag} 页面跳转中，重试 ${i + 1}: ${e.message.substring(0, 60)}`);
                await SLEEP(4000);
            }
        }
        return null;
    };

    await browserService.launch();
    try {
        // 直接用交付代码路径：openRegistrationEntry
        const authorizeUrl = oauthService.getAuthUrl();
        const createAccountUrl = oauthService.getCreateAccountUrl();
        console.log(`[探针2] authorize: ${authorizeUrl.substring(0, 80)}...`);
        console.log(`[探针2] create-account: ${createAccountUrl.substring(0, 80)}...`);
        await browserService.openRegistrationEntry(authorizeUrl, createAccountUrl);

        const regPage = await dumpPage('注册页');
        console.log('[探针2] ===== 注册页结果 =====');
        console.log(`[探针2] 落地 URL: ${regPage?.url?.substring(0, 110)}`);
        console.log(`[探针2] 标题: ${regPage?.title}`);
        console.log(`[探针2] 有邮箱输入框: ${regPage?.hasEmailInput}`);
        console.log(`[探针2] 输入框: ${JSON.stringify(regPage?.inputs)}`);
        console.log(`[探针2] 页面文字: ${regPage?.text?.replace(/\n+/g, ' | ')}`);
        await browserService.screenshot('probe2-open-registration-entry.png').catch(() => {});
        console.log(`[探针2] 判定: ${regPage?.hasEmailInput ? 'PASS - 打开即注册表单' : 'FAIL - 仍非注册表单'}`);
    } finally {
        await browserService.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => {
    console.error(`[探针2] 失败: ${e.message}`);
    process.exit(1);
});

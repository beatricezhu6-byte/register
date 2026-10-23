/**
 * 探针：验证纯邮箱模式打开浏览器直接落在注册页（create-account）
 * 只导航 + 截图 + 判断表单，不分配邮箱、不注册、不换 token
 * 运行：node scripts/probe-create-account.js
 */
const path = require('path');
const fs = require('fs');
const { BrowserService } = require('../src/browserService');
const { OAuthService } = require('../src/oauthService');
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));

// 用法：node scripts/probe-create-account.js [plain|params] [--fresh]
const mode = process.argv[2] || 'params';
const useFreshProfile = process.argv.includes('--fresh');

(async () => {
    const proxy = config.proxyHost ? {
        host: config.proxyHost,
        port: config.proxyPort,
        username: config.proxyUsername,
        password: config.proxyPassword,
    } : null;

    let userDataDir = config.browserUserDataDir;
    if (useFreshProfile) {
        userDataDir = path.join(require('os').tmpdir(), 'probe-fresh-profile');
        fs.rmSync(userDataDir, { recursive: true, force: true });
        fs.mkdirSync(userDataDir, { recursive: true });
    }

    const browserService = new BrowserService(proxy, {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        userDataDir,
    });
    const oauthService = new OAuthService({ proxy });

    const targetUrl = mode === 'plain'
        ? 'https://auth.openai.com/create-account'
        : oauthService.getCreateAccountUrl();
    console.log(`[探针] 模式: ${mode}${useFreshProfile ? ' + 全新profile' : ''}`);
    console.log(`[探针] 目标 URL: ${targetUrl}`);

    await browserService.launch();
    try {
        await browserService.page.goto(targetUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 60000,
        });
        await browserService.waitForCloudflare(60000);
        await SLEEP(8000);

        // 页面可能仍在跳转（frame detached），重试式采集
        let info = null;
        for (let i = 0; i < 5; i++) {
            try {
                info = await browserService.page.evaluate(() => ({
                    url: location.href,
                    title: document.title,
                    hasEmailInput: !!document.querySelector('input[type="email"], input[name="email"]'),
                    inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                        type: i.type, name: i.name, placeholder: i.placeholder,
                    })),
                    buttons: Array.from(document.querySelectorAll('button')).map(b => (b.innerText || '').trim()).filter(t => t).slice(0, 10),
                    text: (document.body?.innerText || '').substring(0, 300),
                }));
                break;
            } catch (e) {
                console.log(`[探针] 页面跳转中，第 ${i + 1} 次重试: ${e.message.substring(0, 80)}`);
                await SLEEP(4000);
            }
        }
        if (!info) throw new Error('无法稳定采集页面信息');

        const shotPath = path.join(process.cwd(), 'screenshots', `probe-${mode}${useFreshProfile ? '-fresh' : ''}.png`);
        await browserService.screenshot(`probe-${mode}${useFreshProfile ? '-fresh' : ''}.png`).catch((e) => {
            console.log(`[探针] 截图失败: ${e.message}`);
        });

        console.log('[探针] ===== 结果 =====');
        console.log(`[探针] 落地 URL: ${info.url}`);
        console.log(`[探针] 标题: ${info.title}`);
        console.log(`[探针] 有邮箱输入框: ${info.hasEmailInput}`);
        console.log(`[探针] 输入框: ${JSON.stringify(info.inputs)}`);
        console.log(`[探针] 按钮: ${JSON.stringify(info.buttons)}`);
        console.log(`[探针] 页面文字: ${info.text.replace(/\n+/g, ' | ')}`);
        console.log(`[探针] 截图: ${shotPath}`);
        console.log(`[探针] 判定: ${info.hasEmailInput && info.url.includes('create-account') ? 'PASS - 打开即注册页' : 'CHECK - 未见预期注册表单，需人工看截图'}`);
    } finally {
        await browserService.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => {
    console.error(`[探针] 失败: ${e.message}`);
    process.exit(1);
});

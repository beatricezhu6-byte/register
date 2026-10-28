/**
 * 本机 Chrome 启动（puppeteer-real-browser）+ 残留进程清理 + profile 目录抢占
 * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），
 * 方法体逐字迁移，仅 this. → service.，行为零变化。
 */
const fs = require('fs');
const path = require('path');
const { connect } = require('puppeteer-real-browser');

// 原 browserService.js 顶部的模块状态：并发 profile 目录抢占
const activeUserDataDirs = new Set();
let autoProfileCounter = 0;

/** 释放一个 profile 目录占用（close 时调用） */
function releaseUserDataDir(dir) {
    activeUserDataDirs.delete(String(dir).toLowerCase());
}

async function launchLocal(service, ) {
    let dir = service.browserOptions.userDataDir ? path.resolve(service.browserOptions.userDataDir) : '';
    if (dir) {
        // 同步抢占并分配唯一目录，防止并发任务在 await 期间发生竞态
        if (activeUserDataDirs.has(dir.toLowerCase())) {
            const baseDir = dir;
            let candidate = '';
            do {
                candidate = baseDir + '-c' + (++autoProfileCounter);
            } while (activeUserDataDirs.has(candidate.toLowerCase()));
            dir = candidate;
            console.log('[Browser] 检测到并发 profile 占用，自动分配独立目录: ' + dir);
        }
        activeUserDataDirs.add(dir.toLowerCase());
    }
    service.effectiveUserDataDir = dir;

    try {
        // 先清理占用当前 effectiveUserDataDir 的残留 Chrome。
        // 若上次运行异常退出，Chrome 进程可能残留并持有 profile 锁，
        // 新实例会启动失败：窗口停在 about:blank、CDP 端口连接被拒（connect ECONNREFUSED 127.0.0.1:<port>）。
        await service.cleanupStaleChrome();

    const connectOptions = {
        headless: false,
        turnstile: true,
        disableXvfb: process.platform === 'linux' && !!process.env.DISPLAY,
        args: ['--no-sandbox', '--disable-gpu', `--lang=${service.browserOptions.locale}`, '--new-window'],
    };
    if (service.browserOptions.incognito) {
        connectOptions.args.push('--incognito');
    }

    if (connectOptions.disableXvfb) {
        console.log(`[Browser] 使用当前图形会话 DISPLAY=${process.env.DISPLAY}，禁用 puppeteer-real-browser 内置 Xvfb`);
    }

    // 使用显式配置的 Chrome/Chromium 可执行文件
    if (service.browserOptions.useChrome && service.browserOptions.chromePath) {
        // puppeteer-real-browser 底层使用 chrome-launcher，需通过 customConfig.chromePath 指定路径
        connectOptions.customConfig = {
            ...(connectOptions.customConfig || {}),
            chromePath: service.browserOptions.chromePath,
        };
        // 兜底：部分 chrome-launcher 版本会读取 CHROME_PATH
        process.env.CHROME_PATH = service.browserOptions.chromePath;
        console.log(`[Browser] 使用浏览器: ${service.browserOptions.chromePath}`);
    }

    if (service.effectiveUserDataDir) {
        fs.mkdirSync(service.effectiveUserDataDir, { recursive: true });
        connectOptions.customConfig = {
            ...(connectOptions.customConfig || {}),
            userDataDir: service.effectiveUserDataDir,
        };
        console.log('[Browser] 使用用户数据目录: ' + service.effectiveUserDataDir);
    }

    if (service.proxy) {
        connectOptions.proxy = {
            host: service.proxy.host,
            port: service.proxy.port,
            username: service.proxy.username,
            password: service.proxy.password,
        };
        console.log(`[Browser] 使用代理: ${service.proxy.host}:${service.proxy.port}`);
    }

    console.log('[Browser] 启动独立浏览器窗口 (puppeteer-real-browser)...');
    const connectResult = await connect(connectOptions);
    const { page, browser } = connectResult;
    service.browser = browser;

    // 确保使用新开浏览器的首个主页面，不在已有窗口中新开标签页
    let targetPage = page;
    if (!targetPage) {
        const pages = await browser.pages?.();
        targetPage = (pages && pages.length > 0) ? pages[0] : await browser.newPage();
    }
    service.page = targetPage;
    await targetPage.bringToFront();
    await targetPage.setViewport({ width: 1280, height: 900 });
    const locale = service.browserOptions.locale || 'zh-CN';
    await targetPage.setExtraHTTPHeaders({
        'Accept-Language': locale === 'zh-CN' ? 'zh-CN,zh;q=0.9,en;q=0.8' : `${locale},en;q=0.9`,
    });
    // 地区伪装：必须先注册 locale 载体钩子、再注册读取方（顺序关键，反则首屏取空值回退中文）
    if (locale !== 'zh-CN') {
        await targetPage.evaluateOnNewDocument((loc) => {
            window.__museLocale = loc;
        }, locale);
    }
    await targetPage.evaluateOnNewDocument(() => {
        const loc = window.__museLocale || 'zh-CN';
        Object.defineProperty(navigator, 'language', {
            get: () => loc,
        });
        Object.defineProperty(navigator, 'languages', {
            get: () => loc === 'zh-CN' ? ['zh-CN', 'zh', 'en-US', 'en'] : [loc, 'en'],
        });
    });
    // 时区覆盖（CDP emulateTimezone，Intl/Date 均生效）
    if (service.browserOptions.timezone) {
        await targetPage.emulateTimezone(service.browserOptions.timezone);
        console.log(`[Browser] 时区伪装: ${service.browserOptions.timezone}`);
    }
    console.log('[Browser] 独立浏览器已启动 (1280x900)');
    } catch (error) {
        if (service.effectiveUserDataDir) {
            activeUserDataDirs.delete(service.effectiveUserDataDir.toLowerCase());
        }
        throw error;
    }
}

async function cleanupStaleChrome(service, ) {
    const userDataDir = service.effectiveUserDataDir || service.browserOptions.userDataDir;
    if (!userDataDir) return;
    const target = path.resolve(userDataDir).toLowerCase();
    if (activeUserDataDirs.has(target)) return;
    const { execFileSync } = require('child_process');
    let pids = [];
    try {
        if (process.platform === 'win32') {
            // wmic 在新版 Windows 已移除，改用 PowerShell Get-CimInstance
            const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Select-Object ProcessId,CommandLine | Format-List`;
            const out = execFileSync(
                'powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
                { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true }
            );
            for (const block of out.split(/\r?\n\r?\n/)) {
                const pidMatch = /ProcessId\s*:\s*(\d+)/.exec(block);
                const cmdMatch = /CommandLine\s*:\s*([\s\S]*?)(?=\r?\n[A-Za-z]+\s*:|\r?\n\r?\n|$)/.exec(block);
                if (!pidMatch || !cmdMatch) continue;
                const cmd = cmdMatch[1].replace(/"/g, '').toLowerCase();
                if (cmd.includes(`--user-data-dir=${target}`)) pids.push(pidMatch[1]);
            }
        } else {
            const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
            for (const line of out.split('\n')) {
                const m = /^\s*(\d+)\s+(.*)$/.exec(line);
                if (m && m[2].replace(/"/g, '').toLowerCase().includes(`--user-data-dir=${target}`)) pids.push(m[1]);
            }
        }
    } catch (error) {
        console.warn(`[Browser] 检测残留 Chrome 失败: ${error.message}`);
        return;
    }

    for (const pid of pids) {
        try {
            if (process.platform === 'win32') {
                execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            } else {
                process.kill(Number(pid), 'SIGKILL');
            }
            console.log(`[Browser] 已清理占用 profile 的残留 Chrome (PID ${pid})`);
        } catch (error) {
            // 进程可能刚好已退出
        }
    }
}

module.exports = {
    launchLocal,
    cleanupStaleChrome,
    releaseUserDataDir,
};

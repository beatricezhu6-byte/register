/**
 * 接管已打开的指纹浏览器（AdsPower / 比特 / 任意 Chromium）
 *
 * 为什么不用 Local API：AdsPower 免费版不含 Local API（Require api-key）。
 * 但 SunBrowser 启动参数里带 --remote-debugging-port=0，真实端口会写到
 * <user-data-dir>/DevToolsActivePort 第一行，读出来就能用 puppeteer 直接接管。
 *
 * 用法：
 *   node scripts/_attach_cdp.js                     # 列出可接管的环境
 *   node scripts/_attach_cdp.js --goto=<url>        # 接管并打开页面
 *   node scripts/_attach_cdp.js --check             # 接管后报告出口 IP / 时区 / UA
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer-core');

function listProfiles() {
    const ps = 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match \'SunBrowser|Chromium|bitbrowser\' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"';
    const out = execSync(ps, { encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 });
    let rows = [];
    try { rows = JSON.parse(out || '[]'); } catch { return []; }
    if (!Array.isArray(rows)) rows = [rows];

    const profiles = [];
    for (const r of rows) {
        const cmd = String(r.CommandLine || '');
        if (/--type=/.test(cmd)) continue;                 // 只要主进程
        const dir = (cmd.match(/--user-data-dir="?([^"\s]+)"?/) || [])[1];
        if (!dir) continue;
        const portFile = path.join(dir, 'DevToolsActivePort');
        if (!fs.existsSync(portFile)) continue;
        const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).filter(Boolean);
        const port = parseInt(lines[0], 10);
        if (!port) continue;
        const ua = (cmd.match(/--user-agent="([^"]+)"/) || [])[1] || '';
        const lang = (cmd.match(/--lang=([\w-]+)/) || [])[1] || '';
        let mtime = 0;
        try { mtime = fs.statSync(portFile).mtimeMs; } catch (_) { /* ignore */ }
        profiles.push({ pid: r.ProcessId, name: r.Name, dir, port, ua, lang, mtime });
    }
    profiles.sort((a, b) => b.mtime - a.mtime);
    return profiles;
}

(async () => {
    const list = listProfiles();
    if (!list.length) {
        console.log('[attach] 没有可接管的环境 —— 请先在 AdsPower / 比特里点「打开」把窗口开起来');
        return;
    }
    console.log(`[attach] 可接管环境 ${list.length} 个：`);
    for (const p of list) {
        console.log(`  pid=${p.pid} port=${p.port} lang=${p.lang} dir=${p.dir}`);
        console.log(`    UA: ${p.ua.slice(0, 90)}`);
    }

    const pickArg = (process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1];
    const target = pickArg ? (list.find(p => String(p.port) === pickArg) || list[0]) : list[0];
    const browserURL = `http://127.0.0.1:${target.port}`;
    console.log(`[attach] 接管 ${browserURL} ...`);

    const browser = await puppeteer.connect({ browserURL, defaultViewport: null });
    const pages = await browser.pages();
    console.log(`[attach] 已连上，标签页 ${pages.length} 个`);
    for (const p of pages) console.log('  -', p.url());

    const page = pages[0] || await browser.newPage();
    const gotoArg = (process.argv.find(a => a.startsWith('--goto=')) || '').split('=')[1];
    if (gotoArg) {
        await page.goto(gotoArg, { waitUntil: 'domcontentloaded', timeout: 60000 })
            .catch(e => console.log('[attach] goto 失败:', e.message));
        await new Promise(r => setTimeout(r, 3000));
        console.log('[attach] 当前 URL:', page.url());
        console.log('[attach] 标题:', await page.title().catch(() => ''));
    }

    if (process.argv.includes('--check')) {
        // 出口 IP 走 ipify（明文 API），顺便看时区/语言是否与美国家宽一致
        const ipInfo = await page.evaluate(async () => {
            const out = {};
            try {
                const r = await fetch('https://api.ipify.org?format=json');
                out.ip = (await r.json()).ip;
            } catch (e) { out.ip = 'ERR ' + e.message; }
            out.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            out.lang = navigator.language;
            out.languages = (navigator.languages || []).join(',');
            out.ua = navigator.userAgent;
            out.webdriver = navigator.webdriver;
            return out;
        }).catch(e => ({ error: e.message }));
        console.log('[attach] 环境自检:', JSON.stringify(ipInfo, null, 2));
    }

    browser.disconnect();
    console.log('[attach] 已断开（窗口保持打开）');
})();

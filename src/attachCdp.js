/**
 * 接管已打开的指纹浏览器（AdsPower / 比特 / 任意 Chromium 内核）
 *
 * 背景：AdsPower 免费版不含 Local API（接口返回 Require api-key），比特浏览器又受账号窗口数限制，
 *       但两者的内核启动参数都带 --remote-debugging-port=0，真实端口写在
 *       <user-data-dir>/DevToolsActivePort 第一行 —— 读出来就能用 puppeteer 直接接管，
 *       完全不需要商家 API。
 *
 * 环境自检（2026-10-28 实测，AdsPower usa 环境）：
 *   ip 198.51.100.10 / tz America/Phoenix / lang en-US / webdriver false
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function listAttachable() {
    const ps = 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match \'SunBrowser|Chromium|bitbrowser\' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"';
    let out = '';
    try {
        out = execSync(ps, { encoding: 'utf8', maxBuffer: 40 * 1024 * 1024, timeout: 30000 });
    } catch (e) {
        return [];
    }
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
        let lines = [];
        try { lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).filter(Boolean); } catch { continue; }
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

/**
 * 选一个可接管的环境。port 指定则优先用它；否则取最近打开的那个。
 */
function pickAttachable(port) {
    const list = listAttachable();
    if (!list.length) return null;
    if (port) {
        const hit = list.find(p => String(p.port) === String(port));
        if (hit) return hit;
    }
    return list[0];
}

module.exports = { listAttachable, pickAttachable };

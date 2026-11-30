/**
 * 链式代理连通性自测（独立进程，避免 spawnSync 阻塞事件循环）
 * 用法：node scripts/_chain_test.js
 * 起代理后保持运行，另开终端 curl 测试；也可加 --selftest 自己跑 http 请求
 */
const http = require('http');
const https = require('https');
const cfg = require('../src/config');
const { startChainProxy } = require('../src/chainProxy');

// 与 muse-register 一致的粘性会话拼装
let targetUser = cfg.proxyUsername;
if (cfg.proxyStickySession !== false && targetUser && !/-sid-/.test(targetUser)) {
    const sid = cfg.proxyStickySid || ('muse' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    targetUser = `${targetUser}-sid-${sid}-t-${cfg.proxyStickyMinutes || 15}`;
}
console.log('[chain-test] target username =', targetUser);

const srv = startChainProxy({
    listenPort: cfg.proxyChainListenPort || 8899,
    upstream: { host: cfg.proxyUpstreamHost, port: cfg.proxyUpstreamPort, type: cfg.proxyUpstreamType },
    target: { host: cfg.proxyHost, port: cfg.proxyPort, username: targetUser, password: cfg.proxyPassword },
});

srv.on('listening', () => {
    console.log(`[chain-test] listening on 127.0.0.1:${cfg.proxyChainListenPort || 8899}`);
    console.log(`[chain-test] upstream ${cfg.proxyUpstreamHost}:${cfg.proxyUpstreamPort} -> target ${cfg.proxyHost}:${cfg.proxyPort}`);
    if (process.argv.includes('--selftest')) runSelfTest();
});

function requestThroughChain(url, opts = {}) {
    return new Promise((resolve) => {
        const u = new URL(url);
        const body = opts.body ? Buffer.from(opts.body) : null;
        const headers = Object.assign({}, opts.headers || {});
        if (body) headers['Content-Length'] = body.length;
        const req = (u.protocol === 'https:' ? https : http).request({
            host: '127.0.0.1',
            port: cfg.proxyChainListenPort || 8899,
            method: opts.method || 'GET',
            path: url,
            headers: Object.assign({ Host: u.host }, headers),
            rejectUnauthorized: false,
            timeout: 30000,
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 400) }));
        });
        req.on('error', (e) => resolve({ error: e.message }));
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        if (body) req.write(body);
        req.end();
    });
}

async function runSelfTest() {
    const targets = [
        ['https://api.ipify.org', {}],
        ['https://muse.ai/join', {}],
        ['https://mail.opcinbox.com/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: cfg.mailAdminEmail, password: cfg.mailAdminPassword }),
        }],
    ];
    for (const [url, o] of targets) {
        const t0 = Date.now();
        const r = await requestThroughChain(url, o);
        console.log(`[chain-test] ${url} -> ${r.error ? 'ERR ' + r.error : r.status} (${Date.now() - t0}ms) ${r.body ? r.body.replace(/\s+/g, ' ').slice(0, 160) : ''}`);
    }
    if (!process.argv.includes('--keep')) { srv.close(); process.exit(0); }
}

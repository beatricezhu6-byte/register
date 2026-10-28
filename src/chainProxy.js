/**
 * 本地链式代理（Proxy Chain）
 * 目的：部分住宅代理（如 Cliproxy 动态家宽）屏蔽大陆源 IP，本机直连会被拒（forbidden ip）。
 * 解决：本地起一个 HTTP 代理，所有流量先经「上游代理（Clash 等，境外出口）」连到「目标代理（Cliproxy）」，
 *       再由目标代理出到真实站点。等价于 curl 的 --preproxy + --proxy 链式。
 *
 * 用法：
 *   const { startChainProxy } = require('./chainProxy');
 *   const srv = startChainProxy({
 *     listenPort: 8899,
 *     upstream: { host: '127.0.0.1', port: 7897, type: 5 },   // 上游 = Clash（SOCKS5）
 *     target:   { host: 'us2.cliproxy.io', port: 3010, username: 'xx-region-US', password: 'yy' }, // 目标住宅代理（HTTP）
 *   });
 *   // 浏览器/邮箱把代理设成 127.0.0.1:8899 即可
 *   // srv.close(); // 收尾
 */
const net = require('net');
const { SocksClient } = require('socks');

const CRLF = '\r\n';
const DEBUG = !!process.env.CHAIN_DEBUG;
const dbg = (...a) => { if (DEBUG) console.log('[chainProxy]', ...a); };

function startChainProxy(opts) {
    const {
        listenPort,
        listenHost = '127.0.0.1',
        upstream,   // { host, port, type(4|5), username?, password? }
        target,     // { host, port, username, password }  —— HTTP 代理
    } = opts || {};

    if (!upstream || !upstream.host) throw new Error('chainProxy: 缺少 upstream（上游代理）');
    if (!target || !target.host) throw new Error('chainProxy: 缺少 target（目标代理）');

    const targetAuth = target.username
        ? 'Basic ' + Buffer.from(`${target.username}:${target.password || ''}`).toString('base64')
        : '';

    // 通过上游代理建立到「目标代理」的 TCP 隧道
    function dialTarget(cb) {
        dbg(`dial via ${upstream.host}:${upstream.port} -> ${target.host}:${target.port}`);
        SocksClient.createConnection({
            proxy: {
                host: upstream.host,
                port: upstream.port,
                type: Number(upstream.type) || 5,
                userId: upstream.username || undefined,
                password: upstream.password || undefined,
            },
            command: 'connect',
            destination: { host: target.host, port: target.port },
            timeout: 20000,
        }).then(info => { dbg('dial OK'); cb(null, info.socket); }).catch(err => { dbg('dial ERR', err.message); cb(err); });
    }

    const server = net.createServer((client) => {
        client.setNoDelay(true);
        let buf = Buffer.alloc(0);
        let handled = false;

        const onData = (chunk) => {
            if (handled) return;
            buf = Buffer.concat([buf, chunk]);
            const headEnd = buf.indexOf('\r\n\r\n');
            if (headEnd === -1) {
                if (buf.length > 128 * 1024) { client.destroy(); }
                return;
            }
            handled = true;
            client.removeListener('data', onData);

            const head = buf.slice(0, headEnd + 4).toString('latin1');
            const rest = buf.slice(headEnd + 4);
            const firstLine = head.split(CRLF)[0] || '';
            const method = (firstLine.split(' ')[0] || '').toUpperCase();
            const url = (firstLine.split(' ')[1] || '');
            dbg(`req ${method} ${url}`);

            dialTarget((err, up) => {
                if (err || !up) {
                    try { client.write(`HTTP/1.1 502 Bad Gateway${CRLF}${CRLF}`); } catch (_) {}
                    client.destroy();
                    return;
                }
                up.setNoDelay(true);
                up.on('error', () => client.destroy());
                client.on('error', () => up.destroy());

                if (method === 'CONNECT') {
                    // HTTPS：让目标代理为目标站点建隧道
                    up.write(
                        `CONNECT ${url} HTTP/1.1${CRLF}` +
                        `Host: ${url}${CRLF}` +
                        (targetAuth ? `Proxy-Authorization: ${targetAuth}${CRLF}` : '') +
                        CRLF
                    );
                    let rbuf = Buffer.alloc(0);
                    const onUp = (c) => {
                        rbuf = Buffer.concat([rbuf, c]);
                        const e = rbuf.indexOf('\r\n\r\n');
                        if (e === -1) return;
                        up.removeListener('data', onUp);
                        const status = rbuf.slice(0, rbuf.indexOf(CRLF)).toString('latin1');
                        if (!/ 200/.test(status)) {
                            try { client.write(`HTTP/1.1 502 Bad Gateway${CRLF}${CRLF}`); } catch (_) {}
                            up.destroy(); client.destroy();
                            return;
                        }
                        client.write(`HTTP/1.1 200 Connection Established${CRLF}${CRLF}`);
                        const leftover = rbuf.slice(e + 4);
                        if (leftover.length) client.write(leftover);
                        if (rest.length) up.write(rest);
                        up.pipe(client);
                        client.pipe(up);
                    };
                    up.on('data', onUp);
                } else {
                    // 明文 HTTP：请求行本就是绝对 URI，直接转发给目标代理（补 Proxy-Authorization）
                    let raw = head;
                    if (targetAuth) {
                        raw = raw.replace(/\r\n\r\n$/, `${CRLF}Proxy-Authorization: ${targetAuth}${CRLF}${CRLF}`);
                    }
                    up.write(raw);
                    if (rest.length) up.write(rest);
                    up.pipe(client);
                    client.pipe(up);
                }
            });
        };

        client.on('data', onData);
        client.on('error', () => {});
    });

    server.on('error', (e) => {
        console.warn('[chainProxy] server error: ' + e.message);
    });

    server.listen(listenPort, listenHost);
    return server;
}

module.exports = { startChainProxy };

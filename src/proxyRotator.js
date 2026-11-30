/**
 * 代理轮换器：通过 Clash/mihomo 命名管道外部控制器切换出口节点
 * 用途：Muse 注册等场景「一号一节点」，降低同 IP 多账号关联风险
 * 依赖：本机 Clash Verge 运行中（运行时配置 external-controller-pipe: \\.\pipe\verge-mihomo）
 * 用法：
 *   const { ProxyRotator } = require('../src/proxyRotator');
 *   const rotator = ProxyRotator.fromConfig(config);   // 不可用返回 null
 *   await rotator.rotate();                            // 切到下一个节点
 */
const fs = require('fs');
const path = require('path');
const net = require('net');

const DEFAULT_PIPE = '\\\\.\\pipe\\verge-mihomo';
const DEFAULT_SECRET = 'set-your-secret';
const DEFAULT_GROUP = '🐟漏网之鱼';

/** 通过 Windows 命名管道发一次 HTTP 请求给 mihomo 外部控制器 */
function httpOverPipe(pipePath, secret, method, reqPath, body = '') {
    return new Promise((resolve, reject) => {
        const socket = net.connect(pipePath);
        let buf = '';
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('pipe timeout'));
        }, 8000);
        socket.on('connect', () => {
            const headers = [
                `${method} ${reqPath} HTTP/1.1`,
                'Host: 127.0.0.1',
                `Authorization: Bearer ${secret}`,
            ];
            if (body) {
                headers.push('Content-Type: application/json');
                headers.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`);
            }
            headers.push('Connection: close');
            socket.write(headers.join('\r\n') + '\r\n\r\n' + body, 'utf8');
        });
        socket.on('data', d => { buf += d.toString('utf8'); });
        socket.on('error', err => { clearTimeout(timer); reject(err); });
        socket.on('close', () => { clearTimeout(timer); resolve(buf); });
    });
}

function parseJsonBody(resp) {
    const s = resp.indexOf('{');
    const e = resp.lastIndexOf('}');
    if (s < 0 || e <= s) return null;
    try { return JSON.parse(resp.slice(s, e + 1)); } catch (_) { return null; }
}

/** 从 Clash Verge 配置目录解析当前订阅文件路径 */
function resolveProfileYaml(configDir) {
    const profilesYaml = path.join(configDir, 'profiles.yaml');
    const text = fs.readFileSync(profilesYaml, 'utf8');
    const cur = /^current:\s*(\S+)/m.exec(text);
    if (!cur) return null;
    const itemRe = /-\s+uid:\s*(\S+)[\s\S]*?file:\s*(\S+)/g;
    let m;
    while ((m = itemRe.exec(text))) {
        if (m[1] === cur[1]) return path.join(configDir, 'profiles', m[2].trim());
    }
    return null;
}

/** 解析订阅 YAML 的 proxies 段，取名字含美国的节点 */
function parseUsNodes(yamlPath) {
    const lines = fs.readFileSync(yamlPath, 'utf8').split(/\r?\n/);
    const names = [];
    let inProxies = false;
    for (const line of lines) {
        if (/^proxies:\s*$/.test(line)) { inProxies = true; continue; }
        if (inProxies && /^\S/.test(line)) inProxies = false; // 顶级键，段结束
        if (!inProxies) continue;
        const nm = /name:\s*(?:'([^']+)'|"([^"]+)"|([^,}\]]+?))\s*(?:,|}|$)/.exec(line);
        const name = nm ? (nm[1] || nm[2] || nm[3] || '').trim() : '';
        if (name && /美国|United States|\bUS\b/i.test(name)) names.push(name);
    }
    return [...new Set(names)];
}

/** 查询某分组当前选中的节点 */
async function getCurrentNode(group, { pipe = DEFAULT_PIPE, secret = DEFAULT_SECRET } = {}) {
    const resp = await httpOverPipe(pipe, secret, 'GET', `/proxies/${encodeURIComponent(group)}`);
    const data = parseJsonBody(resp);
    return data?.now || null;
}

/** 切换分组到指定节点，返回 { ok, status } */
async function switchNode(group, node, { pipe = DEFAULT_PIPE, secret = DEFAULT_SECRET } = {}) {
    const resp = await httpOverPipe(pipe, secret, 'PUT', `/proxies/${encodeURIComponent(group)}`, JSON.stringify({ name: node }));
    const status = /^HTTP\/1\.1 (\d+)/.exec(resp)?.[1] || '';
    return { ok: status === '204' || status === '200', status };
}

class ProxyRotator {
    constructor({ group = DEFAULT_GROUP, nodes = [], pipe = DEFAULT_PIPE, secret = DEFAULT_SECRET } = {}) {
        this.group = group;
        this.nodes = nodes;
        this.pipe = pipe;
        this.secret = secret;
        this.cursor = -1; // 首次 next() 取 nodes[0]
        this.lastNode = null;
    }

    /**
     * 从配置构建轮换器；不满足条件返回 null（单节点 / 用户关闭 / 环境不可用）
     * config 字段：museRotateProxy(false 关闭)、museProxyGroup、museProxyNodes(手动指定优先)、
     *              museClashConfigDir(默认取 APPDATA 下 Clash Verge 目录)
     */
    static fromConfig(config = {}) {
        if (config.museRotateProxy === false) return null;
        const configDir = String(config.museClashConfigDir || '').trim()
            || path.join(process.env.APPDATA || '', 'io.github.clash-verge-rev.clash-verge-rev');
        let nodes = Array.isArray(config.museProxyNodes) ? config.museProxyNodes.filter(Boolean) : [];
        if (!nodes.length) {
            try {
                const yaml = resolveProfileYaml(configDir);
                if (yaml) nodes = parseUsNodes(yaml);
            } catch (e) {
                console.warn('[ProxyRotator] 解析 Clash 订阅失败: ' + e.message);
            }
        }
        if (nodes.length < 2) {
            console.warn(`[ProxyRotator] 可用美国节点不足（${nodes.length} 个），轮换未启用`);
            return null;
        }
        return new ProxyRotator({ group: String(config.museProxyGroup || DEFAULT_GROUP), nodes });
    }

    next() {
        this.cursor = (this.cursor + 1) % this.nodes.length;
        return this.nodes[this.cursor];
    }

    /** 把游标对齐到当前生效节点（避免第一次切换切到自己） */
    async syncCursor() {
        try {
            const now = await getCurrentNode(this.group, { pipe: this.pipe, secret: this.secret });
            const idx = this.nodes.indexOf(now);
            if (idx >= 0) this.cursor = idx;
        } catch (_) { /* 管道不可用时保持默认游标 */ }
    }

    /** 切到下一个节点；失败不抛错，返回 { ok, node, status } */
    async rotate() {
        const node = this.next();
        try {
            const r = await switchNode(this.group, node, { pipe: this.pipe, secret: this.secret });
            if (r.ok) this.lastNode = node;
            return { ok: r.ok, node, status: r.status };
        } catch (e) {
            return { ok: false, node, status: e.message };
        }
    }
}

module.exports = { ProxyRotator, switchNode, getCurrentNode, parseUsNodes, resolveProfileYaml };

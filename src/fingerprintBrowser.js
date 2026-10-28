/**
 * 指纹浏览器统一驱动（一号一 profile、一号一代理、随机指纹、跑完删）
 * 支持三家（config.museDriver / --driver 切换，任选一）：
 *   roxy     = RoxyBrowser（本地 API 默认 127.0.0.1:50100，第三方注册机同款协议）
 *   adspower = AdsPower（本地 API 默认 127.0.0.1:50325）
 *   bit      = 比特浏览器（本地 API 默认 127.0.0.1:54345）
 * 统一接口：
 *   testConnection()                  → { ok, message }
 *   createProfile(name, proxy)        → profileId
 *   openProfile(profileId)            → { endpoint, endpointType:'ws'|'http', debugPort }
 *   closeProfile(profileId)
 *   deleteProfile(profileId)
 * 说明：各厂商本地 API 字段名/版本差异大，响应解析全部做多形态兜底，
 *       失败时抛出带原始响应的错误，方便对着厂商文档微调。
 */
const axios = require('axios');

const DRIVERS = ['roxy', 'adspower', 'bit'];

function httpClient(base) {
    return axios.create({
        baseURL: String(base || '').replace(/\/+$/, ''),
        timeout: 30000,
        proxy: false, // 本地 API 直连，绝不能再套代理
    });
}

// 从各家 open 响应里抠出可连接端点：ws:// 直连 / http://host:port 走 CDP / host:port 补 http
function pickEndpoint(payload) {
    const candidates = [];
    const visit = (node, depth) => {
        if (!node || depth > 4) return;
        if (typeof node === 'string') { candidates.push(node); return; }
        if (typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
            if (typeof value === 'string' && /ws|http|debug|devtools|puppeteer|endpoint|address/i.test(key)) {
                candidates.push(value);
            } else if (value && typeof value === 'object') {
                visit(value, depth + 1);
            }
        }
    };
    visit(payload, 0);

    for (const raw of candidates) {
        const value = String(raw || '').trim();
        if (!value) continue;
        if (/^wss?:\/\//i.test(value)) {
            return { endpoint: value, endpointType: 'ws', debugPort: parsePortFrom(value) };
        }
        if (/^https?:\/\//i.test(value)) {
            return { endpoint: value, endpointType: 'http', debugPort: parsePortFrom(value) };
        }
        const hostPort = /^[\w.-]+:\d{2,5}$/.test(value) ? value : '';
        if (hostPort) {
            return { endpoint: `http://${hostPort}`, endpointType: 'http', debugPort: parseInt(hostPort.split(':')[1], 10) };
        }
    }
    return null;
}

function parsePortFrom(url) {
    const m = /:(\d{2,5})(?:\/|$)/.exec(String(url || ''));
    return m ? parseInt(m[1], 10) : 0;
}

// 统一代理描述 → 各家字段。proxy = { host, port, username, password }
function proxyInfo(proxy) {
    if (!proxy || !proxy.host) return null;
    return {
        host: String(proxy.host),
        port: parseInt(proxy.port, 10) || 0,
        username: String(proxy.username || ''),
        password: String(proxy.password || ''),
        type: String(proxy.type || ''),
    };
}

function errorWithResponse(message, response) {
    const err = new Error(message);
    err.response = response;
    return err;
}

// ==================== RoxyBrowser ====================
// 协议来源：第三方注册机 core/roxybrowser_client.py（2026-10-27 提取）
// 认证：token 头 + Authorization: Bearer；create/open/close/delete 四件套
class RoxyBrowserClient {
    constructor(settings = {}) {
        this.settings = settings;
        this.http = httpClient(settings.apiBase || 'http://127.0.0.1:50100');
        this.workspaceId = String(settings.workspaceId || '');
        this.projectId = String(settings.projectId || '');
        this.os = String(settings.os || '');
    }

    headers() {
        const headers = { 'Content-Type': 'application/json' };
        const token = String(this.settings.apiToken || '');
        if (token) {
            headers.token = token;
            headers.Authorization = `Bearer ${token}`;
        }
        return headers;
    }

    async post(path, body) {
        const resp = await this.http.post(path, body, { headers: this.headers() });
        return resp.data;
    }

    async testConnection() {
        try {
            // 轻量探测：打开一个不存在的 profile 列表接口形态不统一，
            // 直接用最小代价的 open 探测（dirId 为空会返回参数错误而非连接错误，足以证明服务活着）
            await this.post('/browser/open', { workspaceId: this.workspaceId, dirId: '__probe__' });
            return { ok: true, message: 'RoxyBrowser API 可达' };
        } catch (error) {
            const status = error?.response?.status;
            if (status) return { ok: true, message: `RoxyBrowser API 可达（HTTP ${status}）` };
            return { ok: false, message: `连接失败: ${error.message}（确认 RoxyBrowser 已启动、端口/Token 正确）` };
        }
    }

    async createProfile(name, proxy) {
        const p = proxyInfo(proxy);
        const os = this.os || (Math.random() < 0.5 ? 'Windows' : 'macOS');
        const proxyInfoBody = p
            ? {
                moduleId: 0,
                proxyMethod: 'custom',
                proxyCategory: 'SOCKS5',
                ipType: 'IPV4',
                protocol: 'socks5',
                host: p.host,
                port: p.port,
                proxyUserName: p.username,
                proxyPassword: p.password,
            }
            : { moduleId: 0, proxyMethod: 'noproxy' };
        const data = await this.post('/browser/create', {
            name,
            os,
            workspaceId: this.workspaceId,
            projectId: this.projectId,
            proxyInfo: proxyInfoBody,
        });
        const id = data?.data?.dirId || data?.data?.id || data?.dirId || data?.id;
        if (!id) throw errorWithResponse(`RoxyBrowser 创建 profile 失败: 未返回 dirId`, data);
        return String(id);
    }

    async openProfile(profileId) {
        const data = await this.post('/browser/open', {
            workspaceId: this.workspaceId,
            dirId: profileId,
            args: [],
            forceOpen: true,
            headless: false,
        });
        const endpoint = pickEndpoint(data?.data || data);
        if (!endpoint) throw errorWithResponse(`RoxyBrowser 打开 profile 失败: 未返回调试端点`, data);
        return endpoint;
    }

    async closeProfile(profileId) {
        try {
            await this.post('/browser/close', { workspaceId: this.workspaceId, dirId: profileId });
        } catch (error) {
            console.warn(`[FP:Roxy] 关闭 profile ${profileId} 失败: ${error.message}`);
        }
    }

    async deleteProfile(profileId) {
        try {
            await this.post('/browser/delete', { workspaceId: this.workspaceId, dirIds: [profileId] });
        } catch (error) {
            console.warn(`[FP:Roxy] 删除 profile ${profileId} 失败: ${error.message}`);
        }
    }
}

// ==================== AdsPower ====================
// 本地 API：create → start → stop → delete；proxy_url 形如 host:port:user:pass
class AdsPowerClient {
    constructor(settings = {}) {
        this.settings = settings;
        this.http = httpClient(settings.apiBase || 'http://127.0.0.1:50325');
        this.groupId = String(settings.groupId || '0');
        this.os = String(settings.os || '');
    }

    params(extra = {}) {
        const token = String(this.settings.apiToken || '');
        return token ? { ...extra, token } : extra;
    }

    async testConnection() {
        try {
            const resp = await this.http.get('/api/v1/user/list', { params: this.params({ page: 1, page_size: 1 }) });
            return { ok: true, message: `AdsPower API 可达（环境数: ${resp.data?.data?.total ?? resp.data?.data?.list?.length ?? '?'}）` };
        } catch (error) {
            const status = error?.response?.status;
            if (status) return { ok: true, message: `AdsPower API 可达（HTTP ${status}）` };
            return { ok: false, message: `连接失败: ${error.message}（确认 AdsPower 已启动、端口正确）` };
        }
    }

    async createProfile(name, proxy) {
        const p = proxyInfo(proxy);
        const userId = `muse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const extra = {
            user_id: userId,
            name,
            group_id: this.groupId,
            domain_name: 'muse.ai',
            open_urls: JSON.stringify(['https://muse.ai/join']),
        };
        if (p) {
            // AdsPower 代理格式：host:port:username:password（无账号则 host:port）
            const auth = p.username ? `${p.host}:${p.port}:${p.username}:${p.password}` : `${p.host}:${p.port}`;
            extra.proxy_url = auth;
            // 链式代理入口是本地 HTTP 代理（127.0.0.1:8899），不能写死 socks5，否则 AdsPower 连不上
            extra.proxy_type = p.type || 'http';
        }
        const resp = await this.http.post('/api/v1/user/create', null, { params: this.params(extra) });
        const data = resp.data;
        const id = data?.data?.id || data?.data?.user_id || data?.id;
        if (!id) throw errorWithResponse(`AdsPower 创建环境失败: ${data?.msg || data?.message || '未返回环境 ID'}`, data);
        return String(id);
    }

    async openProfile(profileId) {
        const resp = await this.http.get('/api/v1/browser/start', {
            params: this.params({ user_id: profileId, open_tabs: 0 }),
        });
        const data = resp.data || {};
        const inner = data.data || data;
        // AdsPower 成功时返回 ws: { puppeteer, selenium }，优先取 puppeteer 的 CDP 端点
        const wsPuppeteer = inner?.ws?.puppeteer;
        if (wsPuppeteer) {
            const value = String(wsPuppeteer);
            return { endpoint: value, endpointType: 'ws', debugPort: parsePortFrom(value) };
        }
        if (data.code !== undefined && Number(data.code) !== 0) {
            throw errorWithResponse(`AdsPower 启动环境失败: ${data.msg || data.message || '未知错误'}（code ${data.code}）`, data);
        }
        const endpoint = pickEndpoint(inner);
        if (!endpoint) throw errorWithResponse(`AdsPower 启动环境失败: ${data?.msg || data?.message || '未返回调试端点'}`, data);
        return endpoint;
    }

    async closeProfile(profileId) {
        try {
            await this.http.get('/api/v1/browser/stop', { params: this.params({ user_id: profileId }) });
        } catch (error) {
            console.warn(`[FP:AdsPower] 停止环境 ${profileId} 失败: ${error.message}`);
        }
    }

    async deleteProfile(profileId) {
        try {
            await this.http.post('/api/v1/user/delete', { user_ids: [profileId] }, { params: this.params() });
        } catch (error) {
            console.warn(`[FP:AdsPower] 删除环境 ${profileId} 失败: ${error.message}`);
        }
    }
}

// ==================== 比特浏览器（BitBrowser） ====================
// 本地 API 与 RoxyBrowser 同宗：create/open/close/delete，open 返回 ws 端点
class BitBrowserClient {
    constructor(settings = {}) {
        this.settings = settings;
        this.http = httpClient(settings.apiBase || 'http://127.0.0.1:54345');
        this.os = String(settings.os || '');
    }

    headers() {
        const headers = { 'Content-Type': 'application/json' };
        const token = String(this.settings.apiToken || '');
        if (token) headers.token = token;
        return headers;
    }

    async post(path, body) {
        const resp = await this.http.post(path, body, { headers: this.headers() });
        return resp.data;
    }

    async testConnection() {
        try {
            await this.post('/browser/open', { id: '__probe__' });
            return { ok: true, message: '比特浏览器 API 可达' };
        } catch (error) {
            const status = error?.response?.status;
            if (status) return { ok: true, message: `比特浏览器 API 可达（HTTP ${status}）` };
            return { ok: false, message: `连接失败: ${error.message}（确认比特浏览器已启动、端口正确）` };
        }
    }

    async createProfile(name, proxy) {
        const p = proxyInfo(proxy);
        // 兼容两代比特浏览器 API：新版用 /browser/add 且 proxyMethod 为数字(0=直连,1=自定义)，
        // 老版用 /browser/create 且 proxyMethod 为字符串。先试新版，404 再回落老版。
        const body = {
            name,
            proxyMethod: p ? 1 : 0,
            browserFingerPrint: { randomFingerprint: true },
        };
        if (p) {
            body.proxyType = p.type || 'http';
            body.host = p.host;
            body.port = String(p.port);
            body.proxyUserName = p.username;
            body.proxyPassword = p.password;
        } else {
            body.proxyType = 'noproxy';
        }
        let data;
        try {
            data = await this.post('/browser/add', body);
        } catch (e) {
            if (e?.response?.status === 404) {
                const legacy = { ...body, proxyMethod: p ? 'custom' : 'noproxy' };
                data = await this.post('/browser/create', legacy);
            } else {
                throw e;
            }
        }
        const id = data?.data?.id || data?.id;
        if (!id) throw errorWithResponse(`比特浏览器创建 profile 失败: 未返回 id`, data);
        return String(id);
    }

    async openProfile(profileId) {
        const data = await this.post('/browser/open', { id: profileId, args: [] });
        const endpoint = pickEndpoint(data?.data || data);
        if (!endpoint) throw errorWithResponse(`比特浏览器打开 profile 失败: 未返回调试端点`, data);
        return endpoint;
    }

    async closeProfile(profileId) {
        try {
            await this.post('/browser/close', { id: profileId });
        } catch (error) {
            console.warn(`[FP:Bit] 关闭 profile ${profileId} 失败: ${error.message}`);
        }
    }

    async deleteProfile(profileId) {
        try {
            await this.post('/browser/delete', { id: profileId });
        } catch (error) {
            console.warn(`[FP:Bit] 删除 profile ${profileId} 失败: ${error.message}`);
        }
    }
}

function createDriver(kind, settings = {}) {
    const k = String(kind || '').toLowerCase();
    if (k === 'roxy') return new RoxyBrowserClient(settings);
    if (k === 'adspower') return new AdsPowerClient(settings);
    if (k === 'bit') return new BitBrowserClient(settings);
    throw new Error(`未知指纹浏览器驱动: ${kind}（可选: ${DRIVERS.join(' / ')}）`);
}

module.exports = { createDriver, DRIVERS };

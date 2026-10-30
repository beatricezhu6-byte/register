const axios = require('axios');
const { randomInt } = require('node:crypto');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { OutlookPool, OutlookMailClient } = require('./outlookProvider');

function buildProxyUrl(proxy) {
    if (!proxy?.host || !proxy?.port) return '';
    const protocol = proxy.protocol || 'http:';
    const auth = proxy.username || proxy.password
        ? `${encodeURIComponent(proxy.username || '')}:${encodeURIComponent(proxy.password || '')}@`
        : '';
    return `${protocol}//${auth}${proxy.host}:${proxy.port}`;
}

function buildAxiosProxyConfig(proxy) {
    const proxyUrl = buildProxyUrl(proxy);
    if (!proxyUrl) return {};
    const isSocks = String(proxy.protocol || '').startsWith('socks');
    const agent = isSocks ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
    return {
        proxy: false,
        httpAgent: agent,
        httpsAgent: agent,
    };
}

class MailProvider {
    constructor(options) {
        this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
        this.adminPassword = options.adminPassword;
        this.sitePassword = options.sitePassword || '';
        this.domain = options.domain;
        this.provider = String(options.provider || 'auto').toLowerCase(); // auto | legacy | cloud-mail | cloudflare-worker | outlook
        this.adminEmail = options.adminEmail || '';
        this.adminToken = options.adminToken || '';
        this.userType = Number(options.userType) || 1;
        this.jwt = null;
        this.address = null;
        this.addressId = null;
        this.addressPassword = null;
        this.addressSessionCache = new Map();
        this.sessionLookupTried = new Set();
        this.proxy = options.proxy || null;
        // Outlook 邮箱池：池实例可由外部注入（与 CLI 共享同一份存储），否则按配置文件自建
        if (this.provider === 'outlook') {
            this.outlookPool = options.outlookPool || new OutlookPool(options.outlookPoolFile);
            this.outlookClient = new OutlookMailClient(
                options.outlookUseProxy === false ? null : this.proxy
            );
            this.outlookAccount = null;
        }
        // 邮箱 Worker 通过代理访问（国内直接连 Cloudflare Worker 不稳定）
        this.axiosDirect = axios.create(buildAxiosProxyConfig(this.proxy));
        if (this.proxy?.host && this.proxy?.port) {
            console.log(`[Mail] 邮箱接口使用代理: ${this.proxy.host}:${this.proxy.port}`);
        }
    }

    async _requestWithRetry(label, requestFn, options = {}) {
        const attempts = options.attempts || 4;
        const baseDelayMs = options.baseDelayMs || 2000;
        let lastError = null;

        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                return await requestFn(attempt);
            } catch (error) {
                lastError = error;
                const status = error?.response?.status;
                const code = error?.code;
                const message = error?.message || 'unknown error';
                const responseDetail = this._summarizeErrorBody(error?.response?.data);
                const retryable =
                    code === 'ETIMEDOUT' ||
                    code === 'ECONNABORTED' ||
                    code === 'ECONNRESET' ||
                    code === 'EAI_AGAIN' ||
                    code === 'ENOTFOUND' ||
                    code === 'EHOSTUNREACH' ||
                    code === 'ENETUNREACH' ||
                    status === 429 ||
                    status === 500 ||
                    status === 520 ||
                    status === 522 ||
                    status === 523 ||
                    status === 524 ||
                    status === 502 ||
                    status === 503 ||
                    status === 504;

                if (!retryable || attempt >= attempts) {
                    if (responseDetail) {
                        console.warn(`[Mail] ${label} 最终失败响应: ${responseDetail}`);
                    }
                    throw error;
                }

                const jitterMs = randomInt(Math.max(250, Math.min(1000, baseDelayMs)));
                const waitMs = baseDelayMs * attempt + jitterMs;
                const detailText = responseDetail ? `，响应: ${responseDetail}` : '';
                console.warn(`[Mail] ${label} 第 ${attempt} 次失败: ${code || status || message}${detailText}，${waitMs}ms 后重试...`);
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }

        throw lastError;
    }

    _summarizeErrorBody(data, maxLength = 500) {
        if (typeof data === 'undefined' || data === null || data === '') return '';
        let text;
        if (typeof data === 'string') {
            text = data;
        } else {
            try {
                text = JSON.stringify(data);
            } catch (error) {
                text = String(data);
            }
        }
        text = text.replace(/\s+/g, ' ').trim();
        return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
    }
    _adminHeaders() {
        const headers = {
            'Content-Type': 'application/json',
            'x-admin-auth': this.adminPassword,
        };
        if (this.sitePassword) {
            headers['x-custom-auth'] = this.sitePassword;
        }
        return headers;
    }

    _addressHeaders() {
        const headers = {};
        if (this.provider === 'cloud-mail') {
            headers['Authorization'] = this.jwt;
        } else {
            headers['Authorization'] = `Bearer ${this.jwt}`;
            if (this.sitePassword) {
                headers['x-custom-auth'] = this.sitePassword;
            }
        }
        return headers;
    }

    _cloudHeaders(token) {
        return {
            'Content-Type': 'application/json',
            'Authorization': token,
        };
    }

    _cloudflareWorkerHeaders() {
        const token = this.adminToken || this.adminPassword || '';
        const headers = {
            'Content-Type': 'application/json',
        };
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }
        return headers;
    }

    _normalizeAddress(address) {
        return String(address || '').trim().toLowerCase();
    }

    _normalizeDomainSuffix(domain) {
        const normalized = String(domain || '').trim().toLowerCase();
        if (!normalized) return '';
        return normalized.startsWith('@') ? normalized : `@${normalized}`;
    }

    _extractAddressParts(address) {
        const normalized = String(address || '').trim();
        const at = normalized.lastIndexOf('@');
        if (at <= 0 || at === normalized.length - 1) return null;
        return {
            name: normalized.slice(0, at),
            domain: normalized.slice(at + 1),
            full: normalized,
        };
    }

    _extractMailsFromPayload(payload) {
        if (!payload) return null;
        if (Array.isArray(payload)) return payload;
        if (Array.isArray(payload.results)) return payload.results;
        if (Array.isArray(payload.mails)) return payload.mails;
        if (payload.data) {
            if (Array.isArray(payload.data)) return payload.data;
            if (Array.isArray(payload.data.results)) return payload.data.results;
            if (Array.isArray(payload.data.mails)) return payload.data.mails;
        }
        return null;
    }

    _extractSessionFromPayload(payload, address) {
        if (!payload || typeof payload !== 'object') return null;
        const jwt = payload.jwt || payload.token || payload.access_token || payload?.data?.jwt || payload?.data?.token;
        if (!jwt) return null;

        const resolvedAddress = payload.address || payload.email || payload?.data?.address || payload?.data?.email || address;
        const addressId = payload.address_id || payload.addressId || payload?.data?.address_id || payload?.data?.addressId || null;
        return {
            address: resolvedAddress,
            jwt,
            addressId,
        };
    }

    _unwrapCloudResponse(responseData, action = 'cloud-mail request') {
        if (!responseData || typeof responseData !== 'object') return responseData;
        if (responseData.code === 200) {
            return responseData.data;
        }
        if (typeof responseData.code !== 'undefined') {
            const msg = responseData.message || `${action} failed`;
            throw new Error(`[cloud-mail] ${msg} (code=${responseData.code})`);
        }
        return responseData;
    }

    _looksLikeLegacyMismatch(error) {
        const status = error?.response?.status;
        const body = error?.response?.data;
        if (status === 404 || status === 405) return true;
        if (typeof body === 'string' && /<!doctype html|<html/i.test(body)) return true;
        return false;
    }

    _normalizeCloudMailRows(rows = []) {
        return rows.map((item) => {
            const content = String(item?.content || '');
            const text = String(item?.text || '');
            const subject = String(item?.subject || '');
            const raw = String(item?.raw || '').trim() || [subject, text, content].filter(Boolean).join('\n\n');
            return { ...item, raw };
        });
    }

    _cacheCurrentSession() {
        const key = this._normalizeAddress(this.address);
        if (!key || !this.jwt) return;
        this.addressSessionCache.set(key, {
            address: this.address,
            jwt: this.jwt,
            addressId: this.addressId || null,
            password: this.addressPassword || null,
        });
    }

    _loadSessionFromCache(address) {
        const key = this._normalizeAddress(address);
        if (!key) return false;
        const cached = this.addressSessionCache.get(key);
        if (!cached) return false;
        this.useExistingAddressSession(cached);
        return true;
    }

    _randomName() {
        const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
        const length = 8 + randomInt(5); // 8-12
        let name = '';
        for (let i = 0; i < length; i++) {
            name += chars[randomInt(chars.length)];
        }
        return name;
    }

    _randomPassword(length = 14) {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$';
        let out = '';
        for (let i = 0; i < length; i++) {
            out += chars[randomInt(chars.length)];
        }
        return `${out}A1!`;
    }

    async _ensureCloudAdminToken() {
        if (this.adminToken) return this.adminToken;

        let email = String(this.adminEmail || '').trim();
        const password = String(this.adminPassword || '').trim();

        // 兼容历史配置：有些部署会把 admin 邮箱和密码都设成同一个邮箱字符串
        if (!email && password.includes('@')) {
            email = password;
            console.log('[Mail][cloud-mail] 未配置 mailAdminEmail，回退为 mailAdminPassword');
        }

        if (!email || !password) {
            throw new Error('[cloud-mail] 缺少管理员登录信息，请配置 mailAdminEmail + mailAdminPassword 或 mailAdminToken');
        }

        const response = await this.axiosDirect.post(
            `${this.baseUrl}/api/login`,
            { email, password },
            { headers: { 'Content-Type': 'application/json' }, timeout: 60000 }
        );
        const data = this._unwrapCloudResponse(response.data, 'login');
        const token = data?.token || data?.jwt || '';
        if (!token) {
            throw new Error('[cloud-mail] /api/login 未返回 token');
        }
        this.adminToken = token;
        return token;
    }

    async _createAddressLegacy(name = null) {
        const emailName = name || this._randomName();
        const response = await this.axiosDirect.post(
            `${this.baseUrl}/admin/new_address`,
            { name: emailName, domain: this.domain, enablePrefix: false },
            { headers: this._adminHeaders(), timeout: 60000 }
        );

        const data = response.data;
        if (!data?.jwt || !data?.address) {
            throw new Error('legacy provider response missing jwt/address');
        }

        this.jwt = data.jwt;
        this.address = data.address;
        this.addressId = data.address_id || null;
        this.addressPassword = null;
        this._cacheCurrentSession();

        console.log(`[Mail] 创建邮箱: ${this.address}`);
        return { jwt: this.jwt, address: this.address, addressId: this.addressId };
    }

    async _createAddressCloudMail(name = null) {
        const adminToken = await this._ensureCloudAdminToken();
        const emailName = name || this._randomName();
        const domainSuffix = this._normalizeDomainSuffix(this.domain);
        if (!domainSuffix) {
            throw new Error('[cloud-mail] mailDomain 为空，无法创建邮箱地址');
        }
        const email = `${emailName}${domainSuffix}`;
        const mailboxPassword = this._randomPassword();

        await this.axiosDirect.post(
            `${this.baseUrl}/api/user/add`,
            {
                email,
                suffix: domainSuffix,
                password: mailboxPassword,
                type: this.userType,
            },
            {
                headers: this._cloudHeaders(adminToken),
                timeout: 60000,
            }
        ).then((res) => this._unwrapCloudResponse(res.data, 'user/add'));

        const loginRes = await this.axiosDirect.post(
            `${this.baseUrl}/api/login`,
            { email, password: mailboxPassword },
            { headers: { 'Content-Type': 'application/json' }, timeout: 60000 }
        );
        const loginData = this._unwrapCloudResponse(loginRes.data, 'login(new mailbox)');
        const userToken = loginData?.token || loginData?.jwt || '';
        if (!userToken) {
            throw new Error('[cloud-mail] 新邮箱登录未返回 token');
        }

        const infoRes = await this.axiosDirect.get(
            `${this.baseUrl}/api/my/loginUserInfo`,
            {
                headers: this._cloudHeaders(userToken),
                timeout: 60000,
            }
        );
        const userInfo = this._unwrapCloudResponse(infoRes.data, 'my/loginUserInfo');
        const accountId = userInfo?.account?.accountId || userInfo?.accountId || null;

        this.jwt = userToken;
        this.address = email;
        this.addressId = accountId;
        this.addressPassword = mailboxPassword;
        this._cacheCurrentSession();

        console.log(`[Mail][cloud-mail] 创建邮箱: ${this.address}`);
        return { jwt: this.jwt, address: this.address, addressId: this.addressId };
    }

    async _createAddressCloudflareWorker(name = null) {
        const baseEmailName = name || this._randomName();
        let requestedEmailName = baseEmailName;
        const domain = String(this.domain || '').trim().replace(/^@/, '');
        if (!domain) {
            throw new Error('[cloudflare-worker] mailDomain 为空，无法生成邮箱地址');
        }

        const response = await this._requestWithRetry(
            '[cloudflare-worker] 创建邮箱',
            (attempt) => {
                requestedEmailName = name ? baseEmailName : (attempt === 1 ? baseEmailName : this._randomName());
                return this.axiosDirect.post(
                    `${this.baseUrl}/api/create-address`,
                    { name: requestedEmailName, domain },
                    {
                        headers: this._cloudflareWorkerHeaders(),
                        timeout: 15000,
                    }
                );
            },
            { attempts: 6, baseDelayMs: 2000 }
        );

        const address = response.data?.address || `${requestedEmailName}@${domain}`;
        this.jwt = this.adminToken || this.adminPassword || 'cloudflare-worker';
        this.address = address;
        this.addressId = response.data?.id || null;
        this.addressPassword = null;
        this._cacheCurrentSession();

        console.log(`[Mail][cloudflare-worker] 创建邮箱: ${this.address}`);
        return { jwt: this.jwt, address: this.address, addressId: this.addressId };
    }

    async _createAddressOutlook() {
        const account = this.outlookPool.allocate();
        if (!account) {
            const error = new Error('[outlook] Outlook 账号池已耗尽（无可用邮箱），请在「Outlook 邮箱池」中导入新的卡密');
            error.code = 'OUTLOOK_POOL_EXHAUSTED';
            throw error;
        }
        this.outlookAccount = account;
        this.address = account.email;
        this.addressId = null;
        this.addressPassword = null;
        this.jwt = 'outlook';

        console.log(`[Mail][outlook] 分配邮箱: ${this.address}`);
        return { jwt: this.jwt, address: this.address, addressId: null };
    }

    async createAddress(name = null) {
        if (this.provider === 'legacy') {
            return await this._createAddressLegacy(name);
        }
        if (this.provider === 'cloud-mail') {
            return await this._createAddressCloudMail(name);
        }
        if (this.provider === 'cloudflare-worker') {
            return await this._createAddressCloudflareWorker(name);
        }
        if (this.provider === 'outlook') {
            return await this._createAddressOutlook();
        }
        if (this.provider === 'opcinbox') {
            return await this._createAddressOpc(name);
        }

        // auto mode: 优先 legacy，不兼容时自动切换 cloud-mail
        try {
            const created = await this._createAddressLegacy(name);
            this.provider = 'legacy';
            return created;
        } catch (error) {
            if (!this._looksLikeLegacyMismatch(error)) {
                throw error;
            }
            console.warn('[Mail] legacy 邮箱接口不兼容，自动切换到 cloud-mail 协议');
            this.provider = 'cloud-mail';
            return await this._createAddressCloudMail(name);
        }
    }

    useExistingAddressSession(session = {}) {
        const { address, jwt, addressId, password } = session;
        if (this.provider === 'outlook') {
            if (!address) {
                throw new Error('[outlook] session requires address');
            }
            const account = this.outlookPool.getAccount(address);
            if (!account) {
                throw new Error(`[outlook] mailbox ${address} not in pool`);
            }
            this.address = account.email;
            this.outlookAccount = account;
            this.jwt = 'outlook';
            console.log(`[Mail][outlook] reuse mailbox: ${this.address}`);
            return;
        }
        if (!address || !jwt) {
            throw new Error('邮箱会话信息不完整，无法复用');
        }
        this.address = address;
        this.jwt = jwt;
        this.addressId = addressId || null;
        this.addressPassword = password || null;
        this._cacheCurrentSession();
        console.log(`[Mail] 已复用邮箱会话: ${this.address}`);
    }

    /**
     * Outlook 绑定成功确认（仅 outlook provider 生效）
     */
    confirmOutlookBound(phone = null) {
        if (!this.address) return;
        if (this.provider === 'outlook') {
            this.outlookPool.markUsed(this.address, phone);
            return;
        }
        if (this.provider === 'opcinbox') {
            // 邮箱绑定成功：库存账号标记已售，后续不再分配给其他任务
            this.markOpcSold(this.address).catch((err) => {
                console.warn(`[Mail][opcinbox] 标记已售失败: ${err.message}`);
            });
        }
    }

    rollbackOutlookAllocation() {
        if (this.provider === 'outlook' && this.address) {
            this.outlookPool.markAvailable(this.address);
        }
        // opcinbox：不标记即等于归还库存（sold_at 保持为空，后续还可再分配）
    }

    markOutlookInvalid(reason = '') {
        if (!this.address) return;
        if (this.provider === 'outlook') {
            this.outlookPool.markInvalid(this.address, reason);
            return;
        }
        if (this.provider === 'opcinbox') {
            // 该邮箱已被 OpenAI 占用（或流程已部分成功）：标记已售，永不再分配
            this.markOpcSold(this.address).catch((err) => {
                console.warn(`[Mail][opcinbox] 标记已售失败: ${err.message}`);
            });
        }
    }

    getInboxUrl() {
        if (this.provider === 'outlook') {
            return 'https://outlook.live.com/mail/0/inbox';
        }
        if (this.provider === 'opcinbox') {
            return `${this.baseUrl}/`;
        }
        if (this.provider === 'cloud-mail') {
            return `${this.baseUrl}/`;
        }
        if (this.provider === 'cloudflare-worker') {
            return `${this.baseUrl}/`;
        }
        return `${this.baseUrl}/?jwt=${this.jwt}`;
    }

    getEmail() {
        return this.address;
    }

    async _getMailsLegacy(limit = 10, offset = 0) {
        const response = await this.axiosDirect.get(
            `${this.baseUrl}/api/mails`,
            {
                params: { limit, offset },
                headers: this._addressHeaders(),
                timeout: 60000,
            }
        );
        return response.data.results || [];
    }

    async _hydrateCloudAccountId() {
        if (this.addressId) return;
        if (!this.jwt) return;
        try {
            const response = await this.axiosDirect.get(
                `${this.baseUrl}/api/my/loginUserInfo`,
                {
                    headers: this._cloudHeaders(this.jwt),
                    timeout: 60000,
                }
            );
            const userInfo = this._unwrapCloudResponse(response.data, 'my/loginUserInfo');
            this.addressId = userInfo?.account?.accountId || userInfo?.accountId || null;
        } catch (error) {
            // ignore, caller will handle missing accountId
        }
    }

    async _getMailsCloudMail(limit = 10) {
        if (!this.jwt) {
            throw new Error('[cloud-mail] 当前邮箱会话不存在，无法获取邮件');
        }

        await this._hydrateCloudAccountId();
        if (!this.addressId) {
            throw new Error('[cloud-mail] accountId 不存在，无法查询邮件');
        }

        const response = await this.axiosDirect.get(
            `${this.baseUrl}/api/email/list`,
            {
                params: {
                    accountId: this.addressId,
                    type: 0,         // RECEIVE
                    size: Math.max(1, Math.min(50, Number(limit) || 10)),
                    emailId: 0,
                    timeSort: 0,
                    allReceive: 0,
                },
                headers: this._cloudHeaders(this.jwt),
                timeout: 60000,
            }
        );

        const data = this._unwrapCloudResponse(response.data, 'email/list');
        const rows = Array.isArray(data?.list) ? data.list : [];
        return this._normalizeCloudMailRows(rows);
    }

    async _getMailsCloudflareWorker(limit = 10, offset = 0) {
        if (!this.address) {
            throw new Error('[cloudflare-worker] 当前邮箱地址不存在，无法获取邮件');
        }
        return await this._getMailsByAddressCloudflareWorker(this.address, limit, offset);
    }

    async _getMailsOutlook(address, limit = 5) {
        if (!address) {
            throw new Error('[outlook] current mailbox missing');
        }
        const account = this.outlookPool.getAccount(address);
        if (!account) {
            throw new Error(`[outlook] mailbox ${address} not in pool`);
        }
        try {
            return await this.outlookClient.fetchMails(account, limit, {
                // OAuth 轮换出新 refresh_token 时回写账号池存储
                onTokenRotated: async (rotatedAccount) => {
                    const stored = this.outlookPool.getAccount(rotatedAccount.email);
                    if (stored) {
                        stored.refreshToken = rotatedAccount.refreshToken;
                        stored.updatedAt = Date.now();
                        this.outlookPool._persist();
                    }
                },
            });
        } catch (error) {
            // 仅 token 彻底失效（两种 scope 均不可用）才标记账号 invalid；网络/服务器错误不标记
            if (error?.tokenFailure) {
                this.outlookPool.markInvalid(address, error.message);
            }
            throw error;
        }
    }

    async getMails(limit = 10, offset = 0) {
        if (this.provider === 'outlook') {
            return await this._getMailsOutlook(this.address, limit);
        }
        if (this.provider === 'opcinbox') {
            return await this._getMailsOpc(this.address, limit);
        }
        if (this.provider === 'cloud-mail') {
            return await this._getMailsCloudMail(limit);
        }
        if (this.provider === 'cloudflare-worker') {
            return await this._getMailsCloudflareWorker(limit, offset);
        }
        return await this._getMailsLegacy(limit, offset);
    }

    async _tryCreateAddressSession(address) {
        const normalized = this._normalizeAddress(address);
        if (!normalized) return false;
        if (this.sessionLookupTried.has(normalized)) return false;
        this.sessionLookupTried.add(normalized);

        const parts = this._extractAddressParts(address);
        if (!parts) return false;
        if (this.domain && parts.domain.toLowerCase() !== String(this.domain).toLowerCase()) return false;

        try {
            const created = await this.createAddress(parts.name);
            const createdAddress = this._normalizeAddress(created?.address);
            if (createdAddress === normalized) {
                return true;
            }
        } catch (error) {
            // ignore and continue fallback
        }
        return false;
    }

    async _tryFetchSessionByAdmin(address) {
        const candidates = [
            { method: 'get', url: '/admin/address', params: { address } },
            { method: 'get', url: '/admin/address', params: { email: address } },
            { method: 'post', url: '/admin/address', data: { address } },
            { method: 'post', url: '/admin/get_address', data: { address } },
            { method: 'post', url: '/admin/get_address', data: { email: address } },
            { method: 'post', url: '/admin/get_address_session', data: { address } },
            { method: 'post', url: '/admin/address_session', data: { address } },
        ];

        for (const candidate of candidates) {
            try {
                const response = await axios({
                    method: candidate.method,
                    url: `${this.baseUrl}${candidate.url}`,
                    params: candidate.params,
                    data: candidate.data,
                    headers: this._adminHeaders(),
                    timeout: 60000,
                });
                const session = this._extractSessionFromPayload(response.data, address);
                if (session && this._normalizeAddress(session.address) === this._normalizeAddress(address)) {
                    this.useExistingAddressSession(session);
                    return true;
                }
            } catch (error) {
                // try next
            }
        }
        return false;
    }

    async _fetchMailsByAdmin(address, limit, offset) {
        const candidates = [
            { method: 'get', url: '/admin/mails', params: { address, limit, offset } },
            { method: 'get', url: '/admin/mails', params: { email: address, limit, offset } },
            { method: 'post', url: '/admin/mails', data: { address, limit, offset } },
            { method: 'get', url: '/admin/get_mails', params: { address, limit, offset } },
            { method: 'get', url: '/api/mails', params: { address, limit, offset } },
            { method: 'get', url: '/api/mails', params: { email: address, limit, offset } },
        ];

        let lastError = null;
        for (const candidate of candidates) {
            try {
                const response = await axios({
                    method: candidate.method,
                    url: `${this.baseUrl}${candidate.url}`,
                    params: candidate.params,
                    data: candidate.data,
                    headers: this._adminHeaders(),
                    timeout: 60000,
                });
                const mails = this._extractMailsFromPayload(response.data);
                if (Array.isArray(mails)) {
                    return mails;
                }
                const session = this._extractSessionFromPayload(response.data, address);
                if (session) {
                    this.useExistingAddressSession(session);
                    return await this.getMails(limit, offset);
                }
            } catch (error) {
                lastError = error;
            }
        }

        if (lastError) throw lastError;
        return [];
    }

    async _getMailsByAddressCloudMail(address, limit = 10) {
        const normalized = this._normalizeAddress(address);
        if (!normalized) {
            throw new Error('email is empty');
        }

        if (this._normalizeAddress(this.address) === normalized && this.jwt) {
            return await this._getMailsCloudMail(limit);
        }

        if (this._loadSessionFromCache(normalized)) {
            return await this._getMailsCloudMail(limit);
        }

        const adminToken = await this._ensureCloudAdminToken();
        const response = await this.axiosDirect.get(
            `${this.baseUrl}/api/allEmail/list`,
            {
                params: {
                    type: 'receive',
                    accountEmail: normalized,
                    size: Math.max(1, Math.min(50, Number(limit) || 10)),
                    emailId: 0,
                    timeSort: 0,
                },
                headers: this._cloudHeaders(adminToken),
                timeout: 60000,
            }
        );
        const data = this._unwrapCloudResponse(response.data, 'allEmail/list');
        const rows = Array.isArray(data?.list) ? data.list : [];
        return this._normalizeCloudMailRows(rows);
    }

    async _getMailsByAddressCloudflareWorker(address, limit = 10, offset = 0) {
        const normalized = this._normalizeAddress(address);
        if (!normalized) {
            throw new Error('email is empty');
        }

        const response = await this.axiosDirect.get(
            `${this.baseUrl}/api/mails`,
            {
                params: {
                    address: normalized,
                    limit: Math.max(1, Math.min(50, Number(limit) || 10)),
                    offset: Math.max(0, Number(offset) || 0),
                },
                headers: this._cloudflareWorkerHeaders(),
                timeout: 60000,
            }
        );
        const mails = this._extractMailsFromPayload(response.data) || [];
        return this._normalizeCloudMailRows(mails);
    }

    async getMailsByAddress(address, limit = 10, offset = 0) {
        if (this.provider === 'outlook') {
            return await this._getMailsOutlook(address, limit);
        }
        if (this.provider === 'opcinbox') {
            return await this._getMailsOpc(address, limit);
        }
        if (this.provider === 'cloud-mail') {
            return await this._getMailsByAddressCloudMail(address, limit);
        }
        if (this.provider === 'cloudflare-worker') {
            return await this._getMailsByAddressCloudflareWorker(address, limit, offset);
        }

        const normalized = this._normalizeAddress(address);
        if (!normalized) {
            throw new Error('email is empty');
        }

        if (this._normalizeAddress(this.address) === normalized && this.jwt) {
            return await this.getMails(limit, offset);
        }

        if (this._loadSessionFromCache(normalized)) {
            return await this.getMails(limit, offset);
        }

        const hasSession = await this._tryCreateAddressSession(normalized) || await this._tryFetchSessionByAdmin(normalized);
        if (hasSession && this._normalizeAddress(this.address) === normalized && this.jwt) {
            return await this.getMails(limit, offset);
        }

        return await this._fetchMailsByAdmin(normalized, limit, offset);
    }

    /* ================= opcinbox 邮箱库存后端 =================
     * 适配 mail.opcinbox.com（邮箱接验证码 · 库存与交付管理后台）
     * 协议（逆向自其 admin 前端）：
     *   登录: POST /api/login {email, password} -> {ok, token, role}
     *   认证: 之后所有请求带 header x-token: <token>
     *   库存: GET  /api/admin/accounts            -> {accounts:[{email, enabled, sold_at, ...}]}
     *   补货: POST /api/admin/accounts/generate   {count} -> 批量生成新邮箱
     *   收件: GET  /api/messages?alias=<邮箱>     -> {messages:[{code, subject, ...}]}（code 为服务端解析好的验证码）
     *   标记: POST /api/admin/accounts/action     {action:'mark', email, field:'sold', value:1}
     */

    _opcHeaders() {
        return {
            'Content-Type': 'application/json',
            'x-token': this.opcToken || '',
        };
    }

    async _ensureOpcToken() {
        if (this.opcToken) return this.opcToken;
        const email = String(this.adminEmail || '').trim();
        const password = String(this.adminPassword || '').trim();
        if (!email || !password) {
            throw new Error('[opcinbox] 缺少管理员账号密码，请配置 mailAdminEmail + mailAdminPassword');
        }
        const response = await this._requestWithRetry(
            '[opcinbox] 管理员登录',
            () => this.axiosDirect.post(
                `${this.baseUrl}/api/login`,
                { email, password },
                { headers: { 'Content-Type': 'application/json' }, timeout: 60000 }
            ),
            { attempts: 4, baseDelayMs: 2000 }
        );
        const data = response.data || {};
        if (!data.ok || !data.token) {
            throw new Error(`[opcinbox] 登录失败: ${data.error || '未知错误'}`);
        }
        this.opcToken = data.token;
        console.log(`[Mail][opcinbox] 管理员登录成功: ${data.email || email}（${data.role || 'unknown'}）`);
        return this.opcToken;
    }

    async _fetchOpcAccounts() {
        await this._ensureOpcToken();
        const response = await this._requestWithRetry(
            '[opcinbox] 获取账号库存',
            () => this.axiosDirect.get(
                `${this.baseUrl}/api/admin/accounts`,
                { headers: this._opcHeaders(), timeout: 60000 }
            ),
            { attempts: 4, baseDelayMs: 2000 }
        );
        const data = response.data || {};
        if (!data.ok) {
            throw new Error(`[opcinbox] 获取账号库存失败: ${data.error || '未知错误'}`);
        }
        return Array.isArray(data.accounts) ? data.accounts : [];
    }

    _isOpcAccountUsable(account) {
        // 可用 = 启用 且 未售出（sold_at 为真实售出时间，mark_sold 为后台手动标记，任一非空即不可再分配）
        return !!(account && account.email && account.enabled === 1 && !account.sold_at && !account.mark_sold);
    }

    async _pickOpcAccount() {
        let accounts = await this._fetchOpcAccounts();
        let usable = accounts.filter(a => this._isOpcAccountUsable(a));
        if (usable.length === 0) {
            // 库存耗尽：尝试生成一批新的再挑（注意：子管理员无生成权限，此处失败仅警告降级）
            console.log('[Mail][opcinbox] 可用库存为空，尝试自动生成 10 个新邮箱...');
            try {
                await this.axiosDirect.post(
                    `${this.baseUrl}/api/admin/accounts/generate`,
                    { count: 10 },
                    { headers: this._opcHeaders(), timeout: 60000 }
                );
                accounts = await this._fetchOpcAccounts();
                usable = accounts.filter(a => this._isOpcAccountUsable(a));
            } catch (err) {
                console.warn(`[Mail][opcinbox] 自动生成失败（子管理员通常无此权限，需主管理员在后台补货）: ${err.message}`);
            }
        }
        if (usable.length === 0) {
            throw new Error('[opcinbox] 账号库存为空，请让主管理员到后台生成新邮箱（子管理员无生成权限）');
        }
        return usable[0];
    }

    async _createAddressOpc() {
        const account = await this._pickOpcAccount();
        this.address = account.email;
        this.addressId = null;
        this.addressPassword = null;
        this.jwt = 'opcinbox';
        this._cacheCurrentSession();
        console.log(`[Mail][opcinbox] 分配库存邮箱: ${this.address}`);
        return { jwt: this.jwt, address: this.address, addressId: null };
    }

    _normalizeOpcMessages(rows = []) {
        return rows.map((m) => {
            const subject = String(m?.subject || '');
            const text = String(m?.text || m?.content || '');
            const code = m?.code ? String(m.code) : '';
            const raw = [subject, text, code ? `验证码: ${code}` : '']
                .filter(v => v.trim().length > 0)
                .join('\n\n');
            return {
                ...m,
                raw,
                subject,
                text,
                code: code || null,
            };
        });
    }

    async _getMailsOpc(address, limit = 10) {
        const normalized = this._normalizeAddress(address);
        if (!normalized) {
            throw new Error('[opcinbox] 邮箱地址为空');
        }
        await this._ensureOpcToken();
        const response = await this._requestWithRetry(
            '[opcinbox] 读取收件箱',
            () => this.axiosDirect.get(
                `${this.baseUrl}/api/messages`,
                {
                    params: { alias: normalized },
                    headers: this._opcHeaders(),
                    timeout: 60000,
                }
            ),
            // 外层 OTP 轮询已有 20 轮×5s 兜底重试；内层只留 2 次，避免偶发断流时
            // 4 连发重试把 opcinbox 砸出 ECONNRESET 雪崩（直连本身稳定，诊断已证）。
            { attempts: 2, baseDelayMs: 1500 }
        );
        const data = response.data || {};
        if (!data.ok) {
            throw new Error(`[opcinbox] 读取收件箱失败: ${data.error || '未知错误'}`);
        }
        return this._normalizeOpcMessages(Array.isArray(data.messages) ? data.messages : []).slice(0, limit);
    }

    async markOpcSold(email) {
        const target = this._normalizeAddress(email || this.address);
        if (!target) return false;
        await this._ensureOpcToken();
        await this._requestWithRetry(
            '[opcinbox] 标记售出',
            () => this.axiosDirect.post(
                `${this.baseUrl}/api/admin/accounts/action`,
                { action: 'mark', email: target, field: 'sold', value: 1 },
                { headers: this._opcHeaders(), timeout: 60000 }
            ),
            { attempts: 3, baseDelayMs: 2000 }
        );
        console.log(`[Mail][opcinbox] 已标记售出: ${target}`);
        return true;
    }
}

module.exports = { MailProvider };


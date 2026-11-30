/**
 * 资源 / 信任供应链统一层（通用控制台·资源供应链层）
 *
 * 把四类资源（邮箱 / 卡 / 代理 / 短信号）统一成 claim → use → release 接口，
 * 并给每个来源打 trust 分（邮箱域名信誉 / 代理出口类型 / 卡 BIN 等级），
 * 让站点适配器能「按需取高信任资源」，降低被服务端信誉决策（排名②账号与环境图谱）拒的概率。
 *
 * 设计原则：
 * - 增量封装：只包已有 store（paymentCardPool / mailProvider / proxyRotator / smsProviderFactory），
 *   不改动 muse-register.js 现有直连调用；新站点用本层，旧 Meta 生产路径保持原样。
 * - 每个 acquire 都返回一个带 release 的 handle，调用方用完必须 release（成功/失败/拒绝三态）。
 * - 多后端可插：邮箱支持 opcinbox / cloud-mail / outlook 池；代理支持 Clash 轮换 / 静态 / 直连。
 */
const config = require('./config');
const { ProxyRotator } = require('./proxyRotator');
const cardPool = require('./paymentCardPool');
const { EMAIL_TRUST, PROXY_TRUST } = require('./trustLevels');

class SupplyChain {
    constructor(cfg = config) {
        this.config = cfg;
        this.rotator = ProxyRotator.fromConfig(cfg) || null;
    }

    emailTrust(domain) {
        const d = String(domain || '').toLowerCase();
        return EMAIL_TRUST[d] != null ? EMAIL_TRUST[d] : 50; // 未知域名给中性分
    }

    /**
     * 领一个邮箱：优先可信邮箱多源调度（outlook/imap/cloudflare_domain，port 参考包机制），
     * 全部失败退回遗留直连（opcinbox/cloud-mail MailProvider）。
     * 返回统一 handle：{ email, trust, checkInbox, waitForOtp, release }
     */
    async acquireEmail(provider, opts = {}) {
        const trusted = ['outlook', 'imap', 'cloudflare_domain'].includes(String(provider || '').toLowerCase());
        // 可信多源调度（EMAIL_SOURCE 顺序兜底）；provider 显式指定可信来源时只用它
        const { acquireEmail: dispatchAcquire } = require('./mailProviders');
        const handle = await dispatchAcquire(trusted ? [provider] : undefined, {
            max_wait: opts.maxWait != null ? opts.maxWait : this.config.otpMaxWait,
            poll_interval: opts.pollInterval != null ? opts.pollInterval : this.config.otpPollInterval,
            settle_seconds: opts.settleSeconds != null ? opts.settleSeconds : this.config.otpSettleSeconds,
        }).catch((e) => { console.warn(`[SupplyChain] 可信邮箱调度失败: ${e.message}`); return null; });
        if (handle) return handle;

        // 遗留直连退回（opcinbox / cloud-mail）
        const MailProvider = require('./mailProvider');
        const mp = new MailProvider({
            baseUrl: this.config.mailBaseUrl,
            adminPassword: this.config.mailAdminPassword,
            sitePassword: this.config.mailSitePassword,
            domain: '',
            provider: (trusted ? this.config.mailProvider : (provider || this.config.mailProvider)),
            adminEmail: this.config.mailAdminEmail,
            adminToken: this.config.mailAdminToken,
            userType: this.config.mailUserType,
            proxy: opts.proxy || null,
        });
        await mp.createAddress();
        const email = mp.getEmail();
        const domain = String(email.split('@')[1] || '');
        const trust = this.emailTrust(domain);
        return {
            type: 'email',
            provider: mp.provider,
            source: mp.provider,
            email,
            domain,
            trust,
            _mp: mp,
            checkInbox: async (limit, offset) => {
                if (mp.getMailsByAddress) {
                    try {
                        const m = await mp.getMailsByAddress(email, limit || 5, offset || 0);
                        return Array.isArray(m) ? m : (m && (m.mails || m.data)) || [];
                    } catch (_) { return []; }
                }
                return [];
            },
            release: async () => {
                if (mp.provider === 'opcinbox' && mp.markOpcSold) {
                    // 先落库再外发（outbox）：崩在"建号成功但没标记"也不会让邮箱被重复分配
                    try {
                        const obx = require('./outbox');
                        await obx.enqueue(`opc-sold:${email}`, 'opc_sold', { email }, getOutboxHandlers(this.config));
                    } catch (_) { /* ignore */ }
                }
            },
        };
    }

    /** 领一张可用卡（原子，并发安全），返回带 release 的 handle */
    acquireCard() {
        const card = cardPool.consumeCard();
        if (!card) return null;
        return {
            type: 'card',
            trust: 80,
            card,
            release: (outcome, error) => cardPool.releaseCard(card.id, outcome, error),
        };
    }

    /**
     * 领一个出口代理：优先 Clash 轮换（一号一节点），否则静态代理，再否则直连。
     */
    async acquireProxy() {
        if (this.rotator) {
            const r = await this.rotator.rotate();
            return {
                type: 'proxy', ok: r.ok, node: r.node, trust: r.ok ? PROXY_TRUST.residential : PROXY_TRUST.none,
                release: () => {},
            };
        }
        if (this.config.proxyHost) {
            return {
                type: 'proxy', ok: true, node: `${this.config.proxyHost}:${this.config.proxyPort}`,
                trust: PROXY_TRUST.residential, release: () => {},
            };
        }
        return { type: 'proxy', ok: true, node: 'direct', trust: PROXY_TRUST.none, release: () => {} };
    }

    /**
     * 领一个短信号（按 config 激活服务商），返回带 getCode / release 的 handle。
     */
    async acquireSms(country) {
        const { createSmsProvider, getActiveSmsService } = require('./smsProviderFactory');
        const provider = createSmsProvider(this.config);
        const service = getActiveSmsService(this.config);
        let number = null;
        let orderId = null;
        try {
            const r = provider.buyNumber ? await provider.buyNumber(service, country) : null;
            number = r && (r.number || r);
            orderId = r && (r.orderId || r.id);
        } catch (e) {
            throw new Error('购买短信号失败: ' + e.message);
        }
        return {
            type: 'sms',
            provider: this.config.smsProvider,
            number,
            orderId,
            service,
            trust: 85,
            getCode: async (timeoutMs) => (provider.getCode ? provider.getCode(orderId, timeoutMs) : null),
            release: async () => {
                if (provider.cancelOrder && orderId) { try { await provider.cancelOrder(orderId); } catch (_) { /* ignore */ } }
            },
        };
    }
}

/** Outbox 处理器注册表（进程启动 retryPending 用同一套，保证补投语义一致） */
function getOutboxHandlers(cfg = config) {
    return {
        opc_sold: async (p) => {
            const MailProvider = require('./mailProvider');
            const mp = new MailProvider({
                baseUrl: cfg.mailBaseUrl,
                adminPassword: cfg.mailAdminPassword,
                sitePassword: cfg.mailSitePassword,
                domain: '',
                provider: 'opcinbox',
                adminEmail: cfg.mailAdminEmail,
                adminToken: cfg.mailAdminToken,
                userType: cfg.mailUserType,
                proxy: null,
            });
            await mp.markOpcSold(p.email);
        },
    };
}

module.exports = { SupplyChain, EMAIL_TRUST, PROXY_TRUST, getOutboxHandlers };

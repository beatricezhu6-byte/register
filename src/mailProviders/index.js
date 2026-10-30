/**
 * 邮箱来源调度层（port 参考包 core/email_provider.py）
 *
 * EMAIL_SOURCE 支持单个或多个来源（逗号分隔，按顺序兜底）：
 *   "outlook"                       — Outlook/Hotmail（refresh_token → Graph/IMAP 直连）
 *   "imap"                          — 通用 IMAP 邮箱池
 *   "cloudflare_domain"             — 自有域名 + QQ-IMAP
 *   "outlook,imap,cloudflare_domain" — 按顺序兜底
 *
 * 参考包默认 outlook、根本不用 opcinbox —— opcinbox 域名已被 Meta 系统性拦截，
 * 这层的目的就是用可信邮箱域名过服务端信誉闸。遗留来源 opcinbox/cloud-mail
 * 不在本层处理（supplyChain 兜底走旧 MailProvider 直连）。
 */
const emailStore = require('../store/emailStore');
const outlookClient = require('./outlookClient');
const imapClient = require('./imapClient');

const VALID_SOURCES = ['outlook', 'imap', 'cloudflare_domain'];

function parseEmailSources(value) {
    let raw;
    if (value == null || value === '') raw = ['outlook'];
    else if (Array.isArray(value)) raw = value;
    else raw = String(value).replace(/[;|]/g, ',').split(',');

    const out = [];
    for (const item of raw) {
        const s = String(item || '').trim().replace(/^['"]|['"]$/g, '').toLowerCase();
        if (!s) continue;
        if (!VALID_SOURCES.includes(s)) continue;
        if (!out.includes(s)) out.push(s);
    }
    return out.length ? out : ['outlook'];
}

/** 根据邮箱判断实际来源（已入库优先，其次域名匹配，最后第一个来源） */
function resolveEmailSource(email) {
    const e = String(email || '').trim().toLowerCase();
    if (emailStore.getOutlookByEmail(e)) return 'outlook';
    if (emailStore.getImapByEmail(e)) return 'imap';
    if (emailStore.getDomainByEmail(e)) return 'cloudflare_domain';
    try {
        const config = require('../config');
        const domain = String(config.emailDomain || '').toLowerCase().trim();
        if (domain && domain !== '-' && e.endsWith('@' + domain)) return 'cloudflare_domain';
    } catch (_) { /* ignore */ }
    return parseEmailSources()[0];
}

function _trustFor(source, email) {
    const domain = String(email.split('@')[1] || '').toLowerCase();
    const { EMAIL_TRUST } = require('../trustLevels');
    let trust = EMAIL_TRUST[domain] != null ? EMAIL_TRUST[domain] : 50;
    if (source === 'outlook') trust = Math.max(trust, 95);
    else if (source === 'cloudflare_domain') trust = Math.max(trust, 90);
    else if (source === 'imap') trust = Math.max(trust, 85);
    return trust;
}

function _pickFromSource(source) {
    if (source === 'outlook') {
        const acct = outlookClient.pickAccount();
        return { email: acct.email, account: acct };
    }
    if (source === 'imap') {
        const acct = imapClient.pickAccount();
        return { email: acct.email, account: acct };
    }
    if (source === 'cloudflare_domain') {
        const email = imapClient.pickDomainEmail();
        return { email, account: null };
    }
    throw new Error(`不支持的邮箱来源: ${source}`);
}

/**
 * 多源领取邮箱（按顺序兜底）。
 * @param sources 来源列表（undefined 用 config.emailSource 默认解析）
 * @returns handle { type, provider, source, email, domain, trust, checkInbox, waitForOtp, release }
 *          全部来源失败返回 null（调用方自行退回遗留直连路径）
 */
async function acquireEmail(sources, opts = {}) {
    const order = parseEmailSources(sources);
    for (const source of order) {
        try {
            const { email, account } = _pickFromSource(source);
            const domain = String(email.split('@')[1] || '');
            const handle = {
                type: 'email',
                provider: source,
                source,
                email,
                domain,
                trust: _trustFor(source, email),
                checkInbox: async (limit, offset) => {
                    if (source === 'outlook') return outlookClient.peekMessages(email, limit || 5);
                    return imapClient.peekMessages(email, limit || 5);
                },
                waitForOtp: async (afterTs, otpOpts = {}) => {
                    const merged = { ...opts, ...otpOpts };
                    if (source === 'outlook') return outlookClient.fetchLatestOtp(email, merged);
                    if (source === 'cloudflare_domain') return imapClient.fetchLatestOtpDomain(email, merged);
                    return imapClient.fetchLatestOtp(email, merged);
                },
                release: async (status) => {
                    const st = status || 'used';
                    if (source === 'outlook') outlookClient.releaseAccount(email, st);
                    else if (source === 'cloudflare_domain') imapClient.releaseDomain(email, st);
                    else imapClient.releaseAccount(email, st);
                },
            };
            console.log(`[EmailProvider] 使用邮箱来源: ${source}, email=${email}, trust=${handle.trust}`);
            return handle;
        } catch (e) {
            console.warn(`[EmailProvider] 来源 ${source} 领取邮箱失败: ${e.message}`);
            continue;
        }
    }
    return null;
}

/** 等待某邮箱的 OTP（按实际来源分发，供固定邮箱/查活场景） */
async function waitForOtp(email, opts = {}) {
    const source = opts.source || resolveEmailSource(email);
    if (source === 'outlook') return outlookClient.fetchLatestOtp(email, opts);
    if (source === 'cloudflare_domain') return imapClient.fetchLatestOtpDomain(email, opts);
    if (source === 'imap') return imapClient.fetchLatestOtp(email, opts);
    throw new Error(`waitForOtp 不支持来源: ${source}`);
}

/** 按实际来源回收邮箱状态 */
async function releaseEmail(email, status = 'available', note = '') {
    const source = resolveEmailSource(email);
    if (source === 'outlook') outlookClient.releaseAccount(email, status);
    else if (source === 'cloudflare_domain') imapClient.releaseDomain(email, status);
    else if (source === 'imap') imapClient.releaseAccount(email, status);
    else return null;
    return source;
}

module.exports = { parseEmailSources, resolveEmailSource, acquireEmail, waitForOtp, releaseEmail, VALID_SOURCES };

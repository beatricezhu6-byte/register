/**
 * 通用 IMAP 邮箱客户端（port 参考包 core/imap_mail_client.py + core/qqmail_client.py）
 *
 * - 通用 IMAP：从 SQLite 池取账号（email + imap_password + server/port/ssl/mailbox），密码登录拉信
 * - 域名邮箱（Cloudflare 域名 + QQ-IMAP）：共享一组 QQ 凭据，仅邮箱前缀不同（random@EMAIL_DOMAIN）
 *
 * 解析用 mailparser（已安装），settle 取 OTP 复用 settleLoop。
 */
const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { looksLikeMuseEmail, looksLikeOpenaiEmail } = require('./otpUtils');
const { runSettleLoop } = require('./settleLoop');
const emailStore = require('../store/emailStore');
const config = require('../config');

const _CONTEXT_CACHE = new Map();

function _imapKey(email) { return String(email || '').trim().toLowerCase(); }

function _rowToImapAccount(row) {
    if (!row) return null;
    return {
        email: row.email,
        password: row.imap_password,
        server: row.imap_server,
        port: parseInt(row.imap_port, 10) || 993,
        username: row.imap_username || row.email,
        ssl: !!row.imap_ssl,
        mailbox: row.imap_mailbox || 'INBOX',
    };
}

function getAccountContext(email) {
    const key = _imapKey(email);
    if (_CONTEXT_CACHE.has(key)) return _CONTEXT_CACHE.get(key);
    const acct = _rowToImapAccount(emailStore.getImapByEmail(email));
    if (acct) _CONTEXT_CACHE.set(key, acct);
    return acct;
}

function pickAccount() {
    const row = emailStore.claimNextImap();
    if (!row) throw new Error('通用 IMAP 账号池没有可用邮箱，请先导入');
    const acct = _rowToImapAccount(row);
    _CONTEXT_CACHE.set(_imapKey(acct.email), acct);
    return acct;
}

function releaseAccount(email, status = 'available') {
    emailStore.releaseImap(email, status);
    _CONTEXT_CACHE.delete(_imapKey(email));
}

async function _parseRawMessage(buffer) {
    const parsed = await simpleParser(buffer);
    const fromText = parsed.from && parsed.from.text ? parsed.from.text : '';
    const toText = parsed.to && parsed.to.text ? parsed.to.text : '';
    const ccText = parsed.cc && parsed.cc.text ? parsed.cc.text : '';
    const dateIso = parsed.date ? new Date(parsed.date).toISOString() : '';
    return {
        subject: parsed.subject || '',
        from: fromText,
        to: (toText + ' ' + ccText).trim(),
        text: parsed.text || '',
        html: parsed.html || '',
        date: dateIso,
        receivedDateTime: dateIso,
        _fetch_source: 'imap',
    };
}

async function _connectAndFetch(account, afterDt, limit = 15) {
    const client = new ImapFlow({
        host: account.server, port: account.port,
        secure: account.ssl !== false, auth: { user: account.username || account.email, pass: account.password },
        logger: false,
    });
    const out = [];
    try {
        await client.connect();
        const mailbox = account.mailbox || 'INBOX';
        const lock = await client.getMailboxLock(mailbox);
        try {
            const searchOpts = afterDt ? { since: afterDt } : { all: true };
            const uids = await client.search(searchOpts, { uid: true });
            const last = uids.slice(-limit);
            if (last.length) {
                for await (const msg of client.fetch(last, { uid: true, source: true })) {
                    if (msg.source) {
                        try { out.push(await _parseRawMessage(msg.source)); } catch (_) { /* ignore */ }
                    }
                }
            }
        } finally { lock.release(); }
    } finally {
        await client.logout().catch(() => {});
    }
    return out;
}

/** 通用 IMAP 取 OTP */
async function fetchLatestOtp(email, opts = {}) {
    const account = getAccountContext(email);
    if (!account) throw new Error(`未找到 ${email} 的 IMAP 账号上下文`);
    const brandFilter = opts.brand === 'openai' ? looksLikeOpenaiEmail : looksLikeMuseEmail;
    const afterDt = new Date((opts.after_ts != null ? opts.after_ts : Date.now() / 1000) * 1000 - 30000);
    const fetchOnce = () => _connectAndFetch(account, afterDt, 15);
    return runSettleLoop(fetchOnce, { ...opts, brandFilter });
}

// ===================== 域名邮箱（Cloudflare 域名 + QQ-IMAP） =====================
function _qqCreds() {
    return {
        server: config.qqImapServer || 'imap.qq.com',
        port: parseInt(config.qqImapPort, 10) || 993,
        email: config.qqImapEmail || '',
        password: config.qqImapPassword || '',
    };
}

function pickDomainEmail() {
    const domain = config.emailDomain;
    if (!domain) throw new Error('EMAIL_DOMAIN 未配置（Cloudflare 域名）');
    const creds = _qqCreds();
    if (!creds.email || !creds.password) throw new Error('QQ_IMAP_EMAIL / QQ_IMAP_PASSWORD 未配置');
    const prefix = crypto.randomBytes(6).toString('hex');
    const email = `${prefix}@${domain}`;
    emailStore.claimNextDomain(email);
    return email;
}

function releaseDomain(email, status = 'available') {
    emailStore.releaseDomain(email, status);
}

async function fetchLatestOtpDomain(email, opts = {}) {
    const creds = _qqCreds();
    if (!creds.email || !creds.password) throw new Error('QQ_IMAP 凭据未配置');
    const brandFilter = opts.brand === 'openai' ? looksLikeOpenaiEmail : looksLikeMuseEmail;
    const target = String(email || '').trim().toLowerCase();
    const afterDt = new Date((opts.after_ts != null ? opts.after_ts : Date.now() / 1000) * 1000 - 30000);
    const fetchOnce = async () => {
        const all = await _connectAndFetch({ ...creds, username: creds.email, mailbox: 'INBOX' }, afterDt, 15);
        // 仅保留收件地址命中本域名邮箱的邮件（避免捡到其他前缀的旧验证码）
        return all.filter(m => (m.to || '').toLowerCase().includes(target));
    };
    return runSettleLoop(fetchOnce, { ...opts, brandFilter });
}

/** 快速取最近若干封邮件（checkInbox 兼容；不做 settle） */
async function peekMessages(email, limit = 5) {
    const account = getAccountContext(email);
    if (!account) return [];
    const afterDt = new Date(Date.now() - 30 * 60 * 1000);
    try { return await _connectAndFetch(account, afterDt, limit); } catch (_) { return []; }
}

module.exports = {
    pickAccount, getAccountContext, releaseAccount, fetchLatestOtp, peekMessages,
    pickDomainEmail, releaseDomain, fetchLatestOtpDomain,
    // 外部直接给定账号取 OTP（用于测试）
    fetchOtpWithAccount: (account, opts) => { _CONTEXT_CACHE.set(_imapKey(account.email), account); return fetchLatestOtp(account.email, opts); },
};

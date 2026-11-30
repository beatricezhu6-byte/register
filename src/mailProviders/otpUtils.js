/**
 * OTP 检测与抽取通用工具（port 参考包 core/otp_utils.py）
 *
 * 同时识别 Muse(Meta) 与 OpenAI/ChatGPT 两类品牌验证码邮件。
 * 邮件对象统一字段约定（兼容 Graph / Outlook REST / IMAP-mailparser）：
 *   sendEmail / from / fromEmail / from.emailAddress.address -> 发件人
 *   sendName / fromName / from.emailAddress.name           -> 发件人名
 *   subject                                                 -> 主题
 *   text / bodyPreview / bodyText                           -> 纯文本正文
 *   content / html / body / body.content / bodyHtml         -> HTML 正文
 *   date / receivedDateTime                                 -> 时间
 */
const _SENDER_HINTS = [
    'openai', 'chatgpt',
    'muse', 'meta',
    'noreply@muse.ai', 'no-reply@muse.ai',
    'noreply@openai.com',
];

const _BRAND_KEYWORDS = [
    // 品牌名
    'chatgpt', 'openai', 'muse', 'meta',
    // 英文
    'verification code', 'code is', 'your code', 'verify your email',
    // 中文
    '代码', '验证码', '确认码',
    // 日文
    '認証コード', '検証コード', '確認コード', '一時検証', '認証',
    // 韩文
    '인증 코드', '확인 코드',
];

const _OTP_CONTEXT_KEYWORDS = [
    'code', 'verify', 'verification',
    '代码', '验证', '确认',
    'コード', '認証', '検証', '確認',
    '코드', '인증',
];

const _OTP_REGEX = /\b(\d{6})\b/;

function _getField(item, ...names) {
    for (const name of names) {
        if (name.includes('.')) {
            let value = item;
            for (const part of name.split('.')) {
                if (!value || typeof value !== 'object') { value = null; break; }
                value = value[part];
            }
            if (typeof value === 'string' && value) return value;
        } else {
            const value = item ? item[name] : null;
            if (typeof value === 'string' && value) return value;
        }
    }
    return '';
}

/** 是否来自 OpenAI/ChatGPT/Muse/Meta 等需要 OTP 的品牌（函数名沿用参考包） */
function looksLikeOpenaiEmail(item) {
    const sender = _getField(item, 'sendEmail', 'from', 'fromEmail', 'from.emailAddress.address').toLowerCase();
    const senderName = _getField(item, 'sendName', 'fromName', 'from.emailAddress.name').toLowerCase();
    const subject = _getField(item, 'subject').toLowerCase();
    const text = _getField(item, 'text', 'bodyPreview', 'bodyText').toLowerCase();
    const content = _getField(item, 'content', 'html', 'body', 'body.content', 'bodyHtml').toLowerCase();

    if (_SENDER_HINTS.some(h => sender.includes(h) || senderName.includes(h))) return true;
    return _BRAND_KEYWORDS.some(k => subject.includes(k) || text.includes(k) || content.includes(k));
}

/** Muse(Meta) 专用别名 */
function looksLikeMuseEmail(item) {
    const sender = _getField(item, 'sendEmail', 'from', 'fromEmail', 'from.emailAddress.address').toLowerCase();
    const senderName = _getField(item, 'sendName', 'fromName', 'from.emailAddress.name').toLowerCase();
    const subject = _getField(item, 'subject').toLowerCase();
    const text = _getField(item, 'text', 'bodyPreview', 'bodyText').toLowerCase();
    const content = _getField(item, 'content', 'html', 'body', 'body.content', 'bodyHtml').toLowerCase();

    if (sender.includes('muse') || senderName.includes('muse') || sender.includes('meta')) return true;
    if (subject.includes('muse') || text.includes('muse') || content.includes('muse')) return true;
    return _BRAND_KEYWORDS.some(k => subject.includes(k) || text.includes(k) || content.includes(k));
}

/** 抽取 6 位 OTP：主题优先，其次正文（去标签），多码时选离上下文关键字最近的 */
function extractOtp(item) {
    // 1. 主题里恰好一个 6 位数，几乎肯定是 OTP
    const subject = _getField(item, 'subject');
    if (subject) {
        const codesInSubject = subject.match(/\b(\d{6})\b/g) || [];
        if (codesInSubject.length === 1) return codesInSubject[0];
    }

    const candidates = [
        ['text', _getField(item, 'text', 'bodyPreview', 'bodyText')],
        ['html', _getField(item, 'content', 'html', 'body', 'body.content', 'bodyHtml')],
    ];

    for (const [kind, rawBody] of candidates) {
        if (!rawBody) continue;
        let body = String(rawBody);
        // 正文可能含 HTML，统一去标签/style
        body = body.replace(/<style[^>]*>.*?<\/style>/gis, ' ');
        body = body.replace(/<[^>]+>/g, ' ');
        const allCodes = body.match(/\b(\d{6})\b/g) || [];
        if (allCodes.length === 0) continue;
        const bodyLower = body.toLowerCase();
        for (const code of allCodes) {
            const idx = bodyLower.indexOf(code.toLowerCase());
            if (idx < 0) continue;
            const window = bodyLower.slice(Math.max(0, idx - 60), idx + 6 + 60);
            if (_OTP_CONTEXT_KEYWORDS.some(k => window.includes(k.toLowerCase()))) return code;
        }
        return allCodes[0];
    }
    return null;
}

module.exports = { looksLikeOpenaiEmail, looksLikeMuseEmail, extractOtp, _getField };

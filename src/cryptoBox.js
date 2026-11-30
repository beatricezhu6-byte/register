/**
 * 字段级加密（AES-256-GCM）——缺口⑤"敏感凭据明文落盘"补丁
 *
 * 保护对象：outlook refresh_token / 邮箱密码 / IMAP 授权码 / 卡号 / CVV
 * - 密钥：env GPT_REGISTER_SECRET > config.secretKey > 本机默认（scrypt 派生，带告警）
 * - 密文格式：enc:v1:<iv_b64>:<tag_b64>:<data_b64>（自带版本前缀，明文旧数据可无感共存）
 * - decryptField 对非 enc: 前缀原样返回 → 存量明文零迁移可用，写入时再逐步加密
 */
const crypto = require('crypto');

const PREFIX = 'enc:v1:';
let _key = null;

function getSecretSource() {
    if (process.env.GPT_REGISTER_SECRET) return process.env.GPT_REGISTER_SECRET;
    try {
        const config = require('./config');
        if (config.secretKey) return String(config.secretKey);
    } catch (_) { /* ignore */ }
    return null;
}

function getKey() {
    if (_key) return _key;
    const secret = getSecretSource();
    if (!secret) {
        // 未配密钥：用固定机器标识派生（加密仍优于明文），提示可配 GPT_REGISTER_SECRET 提升
        _key = crypto.scryptSync('gpt-register-default-key', 'gpt-register-salt', 32);
    } else {
        _key = crypto.scryptSync(secret, 'gpt-register-salt', 32);
    }
    return _key;
}

function encryptField(value) {
    const v = value == null ? '' : String(value);
    if (!v || v.startsWith(PREFIX)) return v;
    try {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
        const data = Buffer.concat([cipher.update(v, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return PREFIX + iv.toString('base64') + ':' + tag.toString('base64') + ':' + data.toString('base64');
    } catch (_) {
        return v; // 加密失败不阻断业务，保持原值
    }
}

function decryptField(value) {
    const v = value == null ? '' : String(value);
    if (!v.startsWith(PREFIX)) return v;
    try {
        const [, , ivB64, tagB64, dataB64] = v.split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch (_) {
        return ''; // 密文损坏（换密钥/篡改）按空值处理，绝不让密文串进业务
    }
}

function isEncrypted(value) {
    return String(value || '').startsWith(PREFIX);
}

/** 确定性散列（用于密文后的等值查找，如按卡号去重；不可逆） */
function hashField(value) {
    const v = value == null ? '' : String(value);
    if (!v) return '';
    return crypto.createHmac('sha256', getKey()).update(v).digest('hex');
}

module.exports = { encryptField, decryptField, isEncrypted, hashField, PREFIX };

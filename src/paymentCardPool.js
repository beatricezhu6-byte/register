/**
 * 银行卡池（Muse 绑卡用）
 * - 单文件真源 payment-cards.json（gitignore，绝不入库）
 * - 消耗制：一张卡默认最多用 9 次（museCardMaxUse 可配），用完自动标记 exhausted
 * - 状态机：available → in_use → available(失败回滚) / exhausted(成功且达上限) / rejected(卡被拒)
 * - 列表输出一律脱敏（只给后四位 + 品牌），全量卡号仅 consume 内部返回
 */
const fs = require('fs');
const path = require('path');

// 打包版 asar 只读：卡池落 GPT_REGISTER_DATA_DIR（userData），开发模式仍为项目根
const DATA_DIR = process.env.GPT_REGISTER_DATA_DIR ? path.resolve(process.env.GPT_REGISTER_DATA_DIR) : path.resolve(__dirname, '..');
const POOL_FILE = path.join(DATA_DIR, 'payment-cards.json');
const DEFAULT_MAX_USE = 9;

function detectBrand(number) {
    if (/^4/.test(number)) return 'Visa';
    if (/^5[1-5]/.test(number)) return 'MasterCard';
    if (/^3[47]/.test(number)) return 'Amex';
    if (/^6(?:011|5)/.test(number)) return 'Discover';
    return '其他';
}

function luhnOk(number) {
    const digits = String(number).replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) return false;
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (double) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}

function mask(number) {
    const s = String(number || '');
    return s.length >= 4 ? '****' + s.slice(-4) : s;
}

/** 解析一行导入：卡号----MM/YY----CVV----姓名----街道----城市----州----邮编 */
function parseLine(line, maxUse) {
    const parts = String(line || '').split('----').map(s => s.trim());
    if (parts.length < 8) return { ok: false, error: '字段不足 8 段（卡号----有效期----CVV----姓名----街道----城市----州----邮编）' };
    const [number, expiry, cvv, name, street, city, state, zip] = parts;
    if (!/^\d{13,19}$/.test(number)) return { ok: false, error: '卡号格式不正确' };
    if (!luhnOk(number)) return { ok: false, error: '卡号未通过 Luhn 校验（可能粘贴错误）' };
    if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(expiry)) return { ok: false, error: '有效期格式应为 MM/YY' };
    if (!/^\d{3,4}$/.test(cvv)) return { ok: false, error: 'CVV 应为 3-4 位' };
    if (!name) return { ok: false, error: '持卡人姓名为空' };
    if (!/^[A-Z]{2}$/i.test(state)) return { ok: false, error: '州应为 2 位字母（如 CA）' };
    if (!/^\d{5}(-\d{4})?$/.test(zip)) return { ok: false, error: '邮编应为 5 位（或 5+4）' };
    return {
        ok: true,
        card: { number, expiry, cvv, name, street, city, state: state.toUpperCase(), zip },
        maxUse,
    };
}

function loadPool() {
    try {
        if (fs.existsSync(POOL_FILE)) {
            const list = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
            if (Array.isArray(list)) return list;
        }
    } catch (_) { /* 损坏则重置 */ }
    return [];
}

function savePool(list) {
    fs.writeFileSync(POOL_FILE, JSON.stringify(list, null, 2), 'utf8');
}

/** 脱敏视图（给 UI/日志） */
function publicView(card) {
    return {
        id: card.id,
        brand: detectBrand(card.number),
        last4: String(card.number || '').slice(-4),
        masked: mask(card.number),
        expiry: card.expiry,
        name: card.name,
        status: card.status,
        useCount: card.useCount,
        maxUse: card.maxUse,
        lastError: card.lastError || '',
        updatedAt: card.updatedAt || '',
    };
}

/** 导入多行文本，返回 { added, updated, skipped, errors } */
function importCards(text, maxUse = DEFAULT_MAX_USE) {
    const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const pool = loadPool();
    const byNumber = new Map(pool.map(c => [c.number, c]));
    const result = { added: 0, updated: 0, errors: [] };
    const now = new Date().toISOString();

    lines.forEach((line, idx) => {
        if (line.startsWith('#')) return;
        const parsed = parseLine(line, maxUse);
        if (!parsed.ok) {
            result.errors.push(`第 ${idx + 1} 行: ${parsed.error}`);
            return;
        }
        const existing = byNumber.get(parsed.card.number);
        if (existing) {
            // 重复卡号仅更新凭据，保留用量统计
            Object.assign(existing, parsed.card, { updatedAt: now, lastError: '' });
            result.updated++;
        } else {
            const card = {
                id: 'card_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                ...parsed.card,
                status: 'available',
                useCount: 0,
                maxUse: parsed.maxUse,
                lastError: '',
                importedAt: now,
                updatedAt: now,
            };
            pool.push(card);
            byNumber.set(card.number, card);
            result.added++;
        }
    });

    savePool(pool);
    return result;
}

/** 领一张可用卡（available 且未达上限），置 in_use；没有则返回 null */
function consumeCard() {
    const pool = loadPool();
    const card = pool.find(c => c.status === 'available' && c.useCount < (c.maxUse || DEFAULT_MAX_USE));
    if (!card) return null;
    card.status = 'in_use';
    card.updatedAt = new Date().toISOString();
    savePool(pool);
    return card; // 完整信息，仅内部流转用
}

/**
 * 归还一张卡并记结果
 * result: 'success'（useCount+1，达上限转 exhausted）
 *         'failed'（流程失败，回 available 不计次）
 *         'rejected'（卡被商户拒，转 rejected 并记原因）
 */
function releaseCard(id, result, error = '') {
    const pool = loadPool();
    const card = pool.find(c => c.id === id);
    if (!card) return { ok: false, error: '卡不存在' };
    const now = new Date().toISOString();
    if (result === 'success') {
        card.useCount += 1;
        card.lastError = '';
        card.status = card.useCount >= (card.maxUse || DEFAULT_MAX_USE) ? 'exhausted' : 'available';
    } else if (result === 'rejected') {
        card.status = 'rejected';
        card.lastError = String(error || '卡被拒绝').substring(0, 200);
    } else {
        card.status = 'available'; // 失败回滚，不计次
        if (error) card.lastError = String(error).substring(0, 200);
    }
    card.updatedAt = now;
    savePool(pool);
    return { ok: true, status: card.status, useCount: card.useCount };
}

function listCards() {
    return loadPool().map(publicView);
}

function poolStats() {
    const pool = loadPool();
    return {
        total: pool.length,
        available: pool.filter(c => c.status === 'available' && c.useCount < (c.maxUse || DEFAULT_MAX_USE)).length,
        inUse: pool.filter(c => c.status === 'in_use').length,
        exhausted: pool.filter(c => c.status === 'exhausted').length,
        rejected: pool.filter(c => c.status === 'rejected').length,
    };
}

module.exports = {
    POOL_FILE, DEFAULT_MAX_USE,
    detectBrand, mask, parseLine,
    importCards, consumeCard, releaseCard, listCards, poolStats,
};

/**
 * 银行卡池（Muse 绑卡用）——存储层已迁到 SQLite（src/store/cardStore.js）
 * - 真源 = gpt-register.db 的 cards 表（WAL + busy_timeout，跨进程并发安全）
 * - payment-cards.json 降级为镜像：每次变更原子重写，桌面 UI / 人肉查看零改动
 * - 消耗制：一张卡默认最多用 9 次（museCardMaxUse 可改），用完自动标记 exhausted
 * - 状态机：available → in_use → available(失败回滚) / exhausted(成功且达上限) / rejected(卡被拒)
 * - 领卡原子化：UPDATE 带 status 条件 + changes 校验，并发抢不走同一张（JSON 时代的竞态在此根除）
 * - 列表输出一律脱敏（只给后四位 + 品牌），全量卡号仅 consume 内部返回
 */
const cardStore = require('./store/cardStore');

const DEFAULT_MAX_USE = cardStore.DEFAULT_MAX_USE;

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

/** 探测一行用的分隔符：显式分隔符优先，多空格（2+）兜底；单空格/无分隔符返回 null（避免误判地址/姓名内的空格） */
function detectSeparator(raw) {
    if (raw.includes('----')) return '----';
    if (raw.includes('|')) return '|';
    if (raw.includes('\t')) return '\t';
    if (raw.includes(';')) return ';';
    if (raw.includes(',')) return ',';
    if (/\s{2,}/.test(raw)) return /\s{2,}/;
    return null;
}

/**
 * 解析一行导入：卡号·有效期·CVV·姓名·街道·城市·州·邮编
 * 分隔符兼容 ---- / | / tab / ; / , / 多空格；按位置取前 8 段，尾部多余字段（如余额）自动忽略。
 */
function parseLine(line, maxUse) {
    const raw = String(line || '').trim();
    if (!raw) return { ok: false, error: '空行' };
    const sep = detectSeparator(raw);
    if (!sep) {
        return { ok: false, error: '未识别分隔符（支持 ---- / | / tab / ; / , / 多空格；格式：卡号----有效期----CVV----姓名----街道----城市----州----邮编）' };
    }
    const parts = (sep instanceof RegExp ? raw.split(sep) : raw.split(sep)).map(s => s.trim());
    if (parts.length < 8) {
        const label = sep === '----' ? '----' : (sep instanceof RegExp ? '多空格' : sep);
        return { ok: false, error: `字段不足 8 段（需：卡号----有效期----CVV----姓名----街道----城市----州----邮编；当前用[${label}]分隔得到 ${parts.length} 段，多余字段如余额会自动忽略）` };
    }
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
    const result = { added: 0, updated: 0, errors: [] };
    const now = new Date().toISOString();
    const batch = [];

    lines.forEach((line, idx) => {
        if (line.startsWith('#')) return;
        const parsed = parseLine(line, maxUse);
        if (!parsed.ok) {
            result.errors.push(`第 ${idx + 1} 行: ${parsed.error}`);
            return;
        }
        batch.push({
            id: 'card_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '_' + idx,
            ...parsed.card,
            maxUse: parsed.maxUse,
            importedAt: now,
            updatedAt: now,
        });
    });

    if (batch.length > 0) {
        const { added, updated } = cardStore.upsertCards(batch);
        result.added = added;
        result.updated = updated;
    }
    return result;
}

/** 领一张可用卡（available 且未达上限），置 in_use；没有则返回 null。并发安全。 */
function consumeCard() {
    return cardStore.consumeCard(); // 完整信息，仅内部流转用
}

/**
 * 归还一张卡并记结果
 * result: 'success'（useCount+1，达上限转 exhausted）
 *         'failed'（流程失败，回 available 不计次）
 *         'rejected'（卡被商户拒，转 rejected 并记原因）
 */
function releaseCard(id, result, error = '') {
    return cardStore.releaseCard(id, result, error);
}

/** 重置一张卡（UI 按钮）：清用量回 available */
function resetCard(id) {
    return cardStore.resetCard(id);
}

function listCards() {
    return cardStore.listAll().map(publicView);
}

function poolStats() {
    return cardStore.stats();
}

module.exports = {
    POOL_FILE: cardStore.JSON_FILE, DEFAULT_MAX_USE,
    detectBrand, mask, parseLine,
    importCards, consumeCard, releaseCard, resetCard, listCards, poolStats,
};

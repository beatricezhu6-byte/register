/**
 * 卡池 SQLite 仓储（src/store/db.js 之上的业务封装）
 * - 原子领卡：SELECT 候选 + UPDATE...WHERE id=? AND status='available' 双保险，
 *   被并发抢走（changes=0）自动重试——JSON 时代的"两人抢到同一张卡"在这里不可能发生
 * - 每次变更后把整表刷成 payment-cards.json 镜像（原子 rename），桌面 UI/旧读者零改动
 * - 老 payment-cards.json 首次打开自动导入（迁移不丢历史）
 */
const path = require('path');
const { DATA_DIR, getDb, migrateAndMirror, mirrorTable } = require('./db');
const { encryptField, decryptField, hashField } = require('../cryptoBox');

const TABLE = 'cards';
const JSON_FILE = path.join(DATA_DIR, 'payment-cards.json');
const COLUMNS = ['id', 'number', 'expiry', 'cvv', 'name', 'street', 'city', 'state', 'zip', 'status', 'use_count', 'max_use', 'last_error', 'imported_at', 'updated_at'];
const DEFAULT_MAX_USE = 9;

let initialized = false;
function ensureInit() {
    if (initialized) return;
    migrateAndMirror({
        table: TABLE,
        jsonFile: JSON_FILE,
        columns: COLUMNS,
        toRow: (c) => ({
            id: c.id,
            number: c.number,
            expiry: c.expiry,
            cvv: c.cvv,
            name: c.name,
            street: c.street || '',
            city: c.city || '',
            state: c.state || '',
            zip: c.zip || '',
            status: c.status || 'available',
            use_count: Number(c.useCount) || 0,
            max_use: Number(c.maxUse) || DEFAULT_MAX_USE,
            last_error: c.lastError || '',
            imported_at: c.importedAt || '',
            updated_at: c.updatedAt || '',
        }),
        fromRow: (r) => ({
            id: r.id,
            number: decryptField(r.number),
            expiry: r.expiry,
            cvv: decryptField(r.cvv),
            name: r.name,
            street: r.street,
            city: r.city,
            state: r.state,
            zip: r.zip,
            status: r.status,
            useCount: r.use_count,
            maxUse: r.max_use,
            lastError: r.last_error || '',
            importedAt: r.imported_at || '',
            updatedAt: r.updated_at || '',
        }),
    });
    _ensureCryptoColumns();
    initialized = true;
    mirror(); // 加密迁移后立刻刷一次脱敏镜像，避免旧明文残留在 payment-cards.json
}

/**
 * 加密列保障：number_hash（等值查找用 HMAC）+ 存量明文卡号/CVV 一次性加密迁移。
 * number_hash 为空时按明文/密文原值回填哈希（兼容迁移中途）。
 */
function _ensureCryptoColumns() {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(cards)").all().map((c) => c.name);
    if (!cols.includes('number_hash')) {
        db.exec("ALTER TABLE cards ADD COLUMN number_hash TEXT DEFAULT ''");
    }
    const rows = db.prepare("SELECT id, number, cvv, number_hash FROM cards WHERE number_hash='' OR number NOT LIKE 'enc:v1:%'").all();
    if (rows.length === 0) return;
    const upd = db.prepare("UPDATE cards SET number=?, cvv=?, number_hash=? WHERE id=?");
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const r of rows) {
            const plainNumber = decryptField(r.number) || r.number;
            upd.run(encryptField(plainNumber), encryptField(r.cvv || ''), hashField(plainNumber), r.id);
        }
        db.exec('COMMIT');
    } catch (e) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw e;
    }
}

function mirror() {
    ensureInit();
    const db = getDb();
    const rows = db.prepare(`SELECT ${COLUMNS.join(',')} FROM ${TABLE} ORDER BY imported_at, rowid`).all();
    const { writeJsonAtomic } = require('./db');
    // 镜像脱敏：卡号只留后 4 位，CVV 不落明文（真实凭据从 DB 解密取用）
    writeJsonAtomic(JSON_FILE, rows.map((r) => {
        const plain = decryptField(r.number) || r.number;
        return {
            id: r.id, number: plain ? '****' + String(plain).slice(-4) : '', expiry: r.expiry, cvv: r.cvv ? '***' : '', name: r.name,
            street: r.street, city: r.city, state: r.state, zip: r.zip,
            status: r.status, useCount: r.use_count, maxUse: r.max_use,
            lastError: r.last_error || '', importedAt: r.imported_at || '', updatedAt: r.updated_at || '',
        };
    }));
}

function rowToCard(r) {
    return {
        id: r.id, number: decryptField(r.number) || r.number, expiry: r.expiry, cvv: decryptField(r.cvv) || r.cvv, name: r.name,
        street: r.street, city: r.city, state: r.state, zip: r.zip,
        status: r.status, useCount: r.use_count, maxUse: r.max_use,
        lastError: r.last_error || '', importedAt: r.imported_at || '', updatedAt: r.updated_at || '',
    };
}

/** 全量列表（完整信息，内部用） */
function listAll() {
    ensureInit();
    const db = getDb();
    return db.prepare(`SELECT ${COLUMNS.join(',')} FROM ${TABLE} ORDER BY imported_at, rowid`).all().map(rowToCard);
}

/** 导入/更新多张卡（按卡号哈希去重，重复仅更新凭据保留用量），返回 {added, updated}；卡号/CVV 加密落库 */
function upsertCards(cards) {
    ensureInit();
    const db = getDb();
    const insert = db.prepare(`INSERT INTO ${TABLE} (${COLUMNS.join(',')}) VALUES (${COLUMNS.map(() => '?').join(',')})`);
    const update = db.prepare(`UPDATE ${TABLE} SET expiry=?, cvv=?, name=?, street=?, city=?, state=?, zip=?, max_use=?, last_error='', updated_at=? WHERE number_hash=?`);
    let added = 0;
    let updated = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const card of cards) {
            const numberHash = hashField(card.number);
            const existing = db.prepare('SELECT id FROM cards WHERE number_hash=?').get(numberHash);
            if (existing) {
                update.run(card.expiry, encryptField(card.cvv), card.name, card.street || '', card.city || '', card.state || '', card.zip || '', card.maxUse, card.updatedAt, numberHash);
                updated += 1;
            } else {
                insert.run(card.id, encryptField(card.number), card.expiry, encryptField(card.cvv), card.name, card.street || '', card.city || '', card.state || '', card.zip || '', 'available', 0, card.maxUse, '', card.importedAt, card.updatedAt);
                db.prepare('UPDATE cards SET number_hash=? WHERE id=?').run(numberHash, card.id);
                added += 1;
            }
        }
        db.exec('COMMIT');
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw error;
    }
    mirror();
    return { added, updated };
}

/**
 * 领一张可用卡（available 且未达上限），置 in_use。
 * 原子性：UPDATE 带 status='available' 条件，被并发抢走时 changes=0 自动重试。
 */
function consumeCard(maxAttempts = 20) {
    ensureInit();
    const db = getDb();
    const findSql = `SELECT ${COLUMNS.join(',')} FROM ${TABLE} WHERE status='available' AND use_count < max_use ORDER BY imported_at, rowid LIMIT 1`;
    const claimSql = `UPDATE ${TABLE} SET status='in_use', updated_at=? WHERE id=? AND status='available'`;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const candidate = db.prepare(findSql).get();
        if (!candidate) return null;
        const now = new Date().toISOString();
        const result = db.prepare(claimSql).run(now, candidate.id);
        if (result.changes === 1) {
            mirror();
            return rowToCard({ ...candidate, status: 'in_use', updated_at: now });
        }
        // changes=0：并发者抢先领走，重试选下一张
    }
    return null;
}

/**
 * 归还一张卡并记结果
 * result: 'success'（use_count+1，达上限转 exhausted）
 *         'failed'（回 available 不计次）
 *         'rejected'（转 rejected 记原因）
 */
function releaseCard(id, result, error = '') {
    ensureInit();
    const db = getDb();
    const card = db.prepare(`SELECT ${COLUMNS.join(',')} FROM ${TABLE} WHERE id=?`).get(id);
    if (!card) return { ok: false, error: '卡不存在' };
    const now = new Date().toISOString();
    const maxUse = card.max_use || DEFAULT_MAX_USE;
    let status = card.status;
    let useCount = card.use_count;
    let lastError = card.last_error || '';
    if (result === 'success') {
        useCount += 1;
        lastError = '';
        status = useCount >= maxUse ? 'exhausted' : 'available';
    } else if (result === 'rejected') {
        status = 'rejected';
        lastError = String(error || '卡被拒绝').substring(0, 200);
    } else {
        status = 'available';
        if (error) lastError = String(error).substring(0, 200);
    }
    db.prepare(`UPDATE ${TABLE} SET status=?, use_count=?, last_error=?, updated_at=? WHERE id=?`)
        .run(status, useCount, lastError, now, id);
    mirror();
    return { ok: true, status, useCount };
}

/** 重置卡状态（UI 的"重置"按钮）：清用量/错误，回 available */
function resetCard(id) {
    ensureInit();
    const db = getDb();
    const r = db.prepare(`UPDATE ${TABLE} SET status='available', use_count=0, last_error='', updated_at=? WHERE id=?`)
        .run(new Date().toISOString(), id);
    if (r.changes === 0) return { ok: false, error: '卡不存在' };
    mirror();
    return { ok: true };
}

function stats() {
    const pool = listAll();
    return {
        total: pool.length,
        available: pool.filter(c => c.status === 'available' && c.useCount < (c.maxUse || DEFAULT_MAX_USE)).length,
        inUse: pool.filter(c => c.status === 'in_use').length,
        exhausted: pool.filter(c => c.status === 'exhausted').length,
        rejected: pool.filter(c => c.status === 'rejected').length,
    };
}

module.exports = {
    JSON_FILE, DEFAULT_MAX_USE,
    listAll, upsertCards, consumeCard, releaseCard, resetCard, stats,
};

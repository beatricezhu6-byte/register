/**
 * Muse 账号记录 SQLite 仓储
 * - append() 单条 INSERT（AUTOINCREMENT seq 保序），事务内完成 + JSON 镜像
 * - muse-accounts.json 镜像保持原字段名（index/mode/at/email/status/finalUrl/accessToken/
 *   accountId/ownInviteCode/invite/card/node），人肉查看和既有消费者零改动
 * - 老 muse-accounts.json 首次打开自动导入
 */
const path = require('path');
const { DATA_DIR, getDb, migrateAndMirror } = require('./db');

const TABLE = 'muse_accounts';
const JSON_FILE = path.join(DATA_DIR, 'muse-accounts.json');
const COLUMNS = ['seq', 'index_num', 'mode', 'at', 'email', 'status', 'final_url', 'error', 'node', 'access_token', 'account_id', 'own_invite_code', 'invite_json', 'card_json'];

let initialized = false;
function ensureInit() {
    if (initialized) return;
    migrateAndMirror({
        table: TABLE,
        jsonFile: JSON_FILE,
        columns: COLUMNS,
        toRow: (r) => ({
            seq: null, // 自增
            index_num: Number(r.index) || 0,
            mode: r.mode || '',
            at: r.at || '',
            email: r.email || '',
            status: r.status || '',
            final_url: r.finalUrl || '',
            error: r.error || '',
            node: r.node || '',
            access_token: r.accessToken || '',
            account_id: r.accountId || '',
            own_invite_code: r.ownInviteCode || '',
            invite_json: r.invite ? JSON.stringify(r.invite) : '',
            card_json: r.card ? JSON.stringify(r.card) : '',
        }),
        // 镜像与 list() 用同一套 omit-empty 语义，保证形状一致
        fromRow: rowToRecord,
    });
    _ensureTaskIdColumn();
    initialized = true;
}

/** 幂等落库支撑：task_id 列 + 唯一索引（同一任务结果绝不记两次） */
function _ensureTaskIdColumn() {
    const db = getDb();
    const cols = db.prepare('PRAGMA table_info(muse_accounts)').all().map((c) => c.name);
    if (!cols.includes('task_id')) {
        db.exec("ALTER TABLE muse_accounts ADD COLUMN task_id TEXT DEFAULT ''");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_muse_task ON muse_accounts(task_id) WHERE task_id <> ''");
}

function safeParse(text) {
    try { return JSON.parse(text); } catch (_) { return null; }
}

function rowToRecord(row) {
    return {
        index: row.index_num,
        mode: row.mode,
        at: row.at,
        email: row.email,
        status: row.status,
        finalUrl: row.final_url,
        ...(row.error ? { error: row.error } : {}),
        ...(row.node ? { node: row.node } : {}),
        ...(row.access_token ? { accessToken: row.access_token } : {}),
        ...(row.account_id ? { accountId: row.account_id } : {}),
        ...(row.own_invite_code ? { ownInviteCode: row.own_invite_code } : {}),
        ...(row.invite_json ? { invite: safeParse(row.invite_json) } : {}),
        ...(row.card_json ? { card: safeParse(row.card_json) } : {}),
    };
}

/** 追加一条账号记录（事务 + 镜像；带 taskId 时幂等，重复写直接忽略返回 false） */
function append(record) {
    ensureInit();
    const db = getDb();
    const taskId = String(record.taskId || '');
    const stmt = db.prepare(`
        INSERT ${taskId ? 'OR IGNORE' : ''} INTO ${TABLE} (index_num, mode, at, email, status, final_url, error, node, access_token, account_id, own_invite_code, invite_json, card_json, task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN IMMEDIATE');
    let inserted = true;
    try {
        const info = stmt.run(
            Number(record.index) || 0,
            record.mode || '',
            record.at || new Date().toISOString(),
            record.email || '',
            record.status || '',
            record.finalUrl || '',
            record.error || '',
            record.node || '',
            record.accessToken || '',
            record.accountId || '',
            record.ownInviteCode || '',
            record.invite ? JSON.stringify(record.invite) : '',
            record.card ? JSON.stringify(record.card) : '',
            taskId,
        );
        inserted = info.changes > 0;
        db.exec('COMMIT');
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        throw error;
    }
    if (inserted) mirror();
    return inserted;
}

/** 全部记录（按写入顺序） */
function list() {
    ensureInit();
    const db = getDb();
    return db.prepare(`SELECT ${COLUMNS.join(',')} FROM ${TABLE} ORDER BY seq`).all().map(rowToRecord);
}

function mirror() {
    ensureInit();
    const db = getDb();
    const rows = db.prepare(`SELECT ${COLUMNS.join(',')} FROM ${TABLE} ORDER BY seq`).all();
    const { writeJsonAtomic } = require('./db');
    writeJsonAtomic(JSON_FILE, rows.map(rowToRecord));
}

module.exports = { JSON_FILE, append, list };

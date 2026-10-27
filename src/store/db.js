/**
 * SQLite 数据层（node:sqlite，Node 22.5+/Electron 42 内置，零原生依赖零编译）
 *
 * 设计：
 * - DB 为真源：WAL 模式 + busy_timeout，跨进程/跨并发 worker 的读写由 SQLite 串行化，
 *   领卡/销卡等"读-改-写"用单条 UPDATE...WHERE 原子完成（JSON 方案做不到的真事务）
 * - JSON 镜像：每次写入后把表全量刷成对应 JSON 文件（tmp + rename 原子替换），
 *   桌面 UI、旧读者、人肉查看全部零改动；老 JSON 数据首次打开自动导入（迁移不丢历史）
 * - 数据库文件：DATA_DIR/gpt-register.db（DATA_DIR = GPT_REGISTER_DATA_DIR || 项目根，
 *   与 muse-accounts.json / payment-cards.json 同目录，打包版落 userData）
 */
const path = require('path');
const fs = require('fs');

// node:sqlite 每次 require 都会往 stderr 打一条 ExperimentalWarning，
// 桌面任务日志里每跑一次就刷一行，这里定向压制（只压 SQLite 这条，其他警告照常）
const originalEmitWarning = process.emitWarning;
process.emitWarning = function emitWarning(warning, ...rest) {
    const text = typeof warning === 'string' ? warning : (warning?.message || '');
    if (/SQLite is an experimental feature/i.test(text)) return;
    return originalEmitWarning.call(process, warning, ...rest);
};

const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.GPT_REGISTER_DATA_DIR
    ? path.resolve(process.env.GPT_REGISTER_DATA_DIR)
    : path.resolve(__dirname, '..', '..');
const DB_FILE = path.join(DATA_DIR, 'gpt-register.db');

let db = null;

function getDb() {
    if (db) return db;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    db = new DatabaseSync(DB_FILE);
    db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA busy_timeout=5000;
        PRAGMA synchronous=NORMAL;
    `);
    initSchema();
    return db;
}

function initSchema() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS cards (
            id           TEXT PRIMARY KEY,
            number       TEXT NOT NULL,
            expiry       TEXT NOT NULL,
            cvv          TEXT NOT NULL,
            name         TEXT NOT NULL,
            street       TEXT DEFAULT '',
            city         TEXT DEFAULT '',
            state        TEXT DEFAULT '',
            zip          TEXT DEFAULT '',
            status       TEXT NOT NULL DEFAULT 'available',
            use_count    INTEGER NOT NULL DEFAULT 0,
            max_use      INTEGER NOT NULL DEFAULT 9,
            last_error   TEXT DEFAULT '',
            imported_at  TEXT DEFAULT '',
            updated_at   TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status, use_count);

        CREATE TABLE IF NOT EXISTS muse_accounts (
            seq             INTEGER PRIMARY KEY AUTOINCREMENT,
            index_num       INTEGER,
            mode            TEXT DEFAULT '',
            at              TEXT DEFAULT '',
            email           TEXT DEFAULT '',
            status          TEXT DEFAULT '',
            final_url       TEXT DEFAULT '',
            error           TEXT DEFAULT '',
            node            TEXT DEFAULT '',
            access_token    TEXT DEFAULT '',
            account_id      TEXT DEFAULT '',
            own_invite_code TEXT DEFAULT '',
            invite_json     TEXT DEFAULT '',
            card_json       TEXT DEFAULT ''
        );
    `);
}

/** 原子写 JSON：先写临时文件再 rename，读者永远看到完整文件（UI 正在读也不会读到半截） */
function writeJsonAtomic(filePath, value) {
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

function readJsonFile(filePath) {
    try {
        if (fs.existsSync(filePath)) {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (_) { /* 损坏当空处理 */ }
    return [];
}

/**
 * 通用：建表后把老 JSON 数据导入（仅当表为空），然后全量镜像。
 * fromJson: JSON 条目 → 归一化条目（默认原样）；toRow: JSON 条目 → DB 行；fromRow: DB 行 → JSON 条目。
 * 返回 { migrated, mirrored }。
 */
function migrateAndMirror({ table, jsonFile, columns, fromJson, toRow, fromRow }) {
    const identity = (x) => x;
    const fromJsonFn = fromJson || identity;
    const count = getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    let migrated = 0;
    if (count === 0) {
        const legacy = readJsonFile(jsonFile);
        if (legacy.length > 0) {
            const placeholders = columns.map(() => '?').join(',');
            const stmt = db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`);
            db.exec('BEGIN');
            try {
                for (const item of legacy) {
                    const row = toRow(fromJsonFn(item));
                    stmt.run(...columns.map(c => row[c] ?? null));
                    migrated += 1;
                }
                db.exec('COMMIT');
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
            console.log(`[Store] 已从 ${path.basename(jsonFile)} 迁移 ${migrated} 条到 ${table}`);
        }
    }
    mirrorTable({ table, jsonFile, columns, fromRow: fromRow || identity });
    return { migrated, mirrored: true };
}

/** 把表全量刷成 JSON 镜像（原子替换）。rowToJson 把 DB 行还原成 JSON 原始字段名。 */
function mirrorTable({ table, jsonFile, columns, fromRow }) {
    const rows = getDb().prepare(`SELECT ${columns.join(',')} FROM ${table}`).all();
    writeJsonAtomic(jsonFile, rows.map(fromRow));
}

/** 事务封装：BEGIN IMMEDIATE 拿写锁，避免两个进程同时 BUSY 滚成 deadlock */
function transaction(fn) {
    getDb().exec('BEGIN IMMEDIATE');
    try {
        const result = fn();
        getDb().exec('COMMIT');
        return result;
    } catch (error) {
        try { getDb().exec('ROLLBACK'); } catch (_) { /* 已回滚 */ }
        throw error;
    }
}

module.exports = {
    DATA_DIR, DB_FILE, getDb, writeJsonAtomic, readJsonFile,
    migrateAndMirror, mirrorTable, transaction,
};

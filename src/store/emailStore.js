/**
 * 邮箱账号 SQLite 池（port 参考包 core/db 的 outlook/imap/domain 三张表）
 *
 * 复用 db.js 的 getDb / transaction / 镜像机制；每次写入后刷新 JSON 镜像，
 * 供桌面 UI 兼容查看（老读者零改动）。
 *
 * 三张表：
 *   outlook_accounts  — Outlook/Hotmail 账号（refresh_token 调 Graph/IMAP 取码）
 *   imap_accounts     — 通用 IMAP 邮箱
 *   domain_accounts   — Cloudflare 域名邮箱（QQ-IMAP 共享凭据，仅地址不同）
 */
const path = require('path');
const crypto = require('crypto');
const { getDb, transaction, DATA_DIR } = require('./db');
const { encryptField, decryptField } = require('../cryptoBox');

const OUTLOOK_JSON = path.join(DATA_DIR, 'outlook-accounts.json');
const IMAP_JSON = path.join(DATA_DIR, 'imap-accounts.json');
const DOMAIN_JSON = path.join(DATA_DIR, 'domain-accounts.json');

function initSchema() {
    const db = getDb();
    db.exec(`
        CREATE TABLE IF NOT EXISTS outlook_accounts (
            id           TEXT PRIMARY KEY,
            email        TEXT NOT NULL UNIQUE,
            password     TEXT DEFAULT '',
            client_id    TEXT DEFAULT '',
            refresh_token TEXT DEFAULT '',
            status       TEXT NOT NULL DEFAULT 'available',
            note         TEXT DEFAULT '',
            use_count    INTEGER NOT NULL DEFAULT 0,
            last_error   TEXT DEFAULT '',
            imported_at  TEXT DEFAULT '',
            updated_at   TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_outlook_status ON outlook_accounts(status, use_count);

        CREATE TABLE IF NOT EXISTS imap_accounts (
            id             TEXT PRIMARY KEY,
            email          TEXT NOT NULL UNIQUE,
            imap_password  TEXT DEFAULT '',
            imap_server    TEXT DEFAULT '',
            imap_port      INTEGER NOT NULL DEFAULT 993,
            imap_username  TEXT DEFAULT '',
            imap_ssl       INTEGER NOT NULL DEFAULT 1,
            imap_mailbox   TEXT DEFAULT 'INBOX',
            status         TEXT NOT NULL DEFAULT 'available',
            note           TEXT DEFAULT '',
            use_count      INTEGER NOT NULL DEFAULT 0,
            last_error     TEXT DEFAULT '',
            imported_at    TEXT DEFAULT '',
            updated_at     TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_imap_status ON imap_accounts(status, use_count);

        CREATE TABLE IF NOT EXISTS domain_accounts (
            id           TEXT PRIMARY KEY,
            email        TEXT NOT NULL UNIQUE,
            status       TEXT NOT NULL DEFAULT 'available',
            note         TEXT DEFAULT '',
            use_count    INTEGER NOT NULL DEFAULT 0,
            imported_at  TEXT DEFAULT '',
            updated_at   TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_domain_status ON domain_accounts(status, use_count);
    `);
}

function nowIso() { return new Date().toISOString(); }

function mirror(table, jsonFile, rowToJson) {
    const db = getDb();
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    const fs = require('fs');
    const tmp = jsonFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rows.map(rowToJson), null, 2), 'utf8');
    fs.renameSync(tmp, jsonFile);
}

const _mask = (v) => (v ? '***' : '');
const _outlookRowToJson = (r) => ({
    id: r.id, email: r.email, password: _mask(r.password), client_id: r.client_id,
    refresh_token: r.refresh_token ? String(r.refresh_token).slice(0, 8) + '...' : '',
    status: r.status, note: r.note,
    use_count: r.use_count, last_error: r.last_error, updated_at: r.updated_at,
});
const _imapRowToJson = (r) => ({
    id: r.id, email: r.email, imap_password: _mask(r.imap_password), imap_server: r.imap_server,
    imap_port: r.imap_port, imap_username: r.imap_username, imap_ssl: !!r.imap_ssl,
    imap_mailbox: r.imap_mailbox, status: r.status, note: r.note, use_count: r.use_count,
    last_error: r.last_error, updated_at: r.updated_at,
});
const _domainRowToJson = (r) => ({
    id: r.id, email: r.email, status: r.status, note: r.note,
    use_count: r.use_count, updated_at: r.updated_at,
});

function mirrorAll() {
    mirror('outlook_accounts', OUTLOOK_JSON, _outlookRowToJson);
    mirror('imap_accounts', IMAP_JSON, _imapRowToJson);
    mirror('domain_accounts', DOMAIN_JSON, _domainRowToJson);
}

// ===================== Outlook =====================
/** 读出解密（enc:v1: 前缀的才解，存量明文原样通过） */
function _outlookRowOut(r) {
    if (!r) return r;
    return {
        ...r,
        password: decryptField(r.password),
        refresh_token: decryptField(r.refresh_token),
    };
}

function claimNextOutlook() {
    initSchema();
    const db = getDb();
    const row = transaction(() => {
        const r = db.prepare("SELECT * FROM outlook_accounts WHERE status='available' ORDER BY id LIMIT 1").get();
        if (!r) return null;
        db.prepare("UPDATE outlook_accounts SET status='used', use_count=use_count+1, updated_at=? WHERE id=?")
            .run(nowIso(), r.id);
        return { ...r, status: 'used', use_count: (r.use_count || 0) + 1 };
    });
    if (row) mirror('outlook_accounts', OUTLOOK_JSON, _outlookRowToJson);
    return _outlookRowOut(row);
}

function getOutlookByEmail(email) {
    initSchema();
    return _outlookRowOut(getDb().prepare("SELECT * FROM outlook_accounts WHERE email=?").get(email));
}

function releaseOutlook(email, status = 'available', note = '') {
    initSchema();
    getDb().prepare("UPDATE outlook_accounts SET status=?, note=?, updated_at=? WHERE email=?")
        .run(status, note, nowIso(), email);
    mirror('outlook_accounts', OUTLOOK_JSON, _outlookRowToJson);
}

function importOutlookAccounts(records) {
    initSchema();
    const db = getDb();
    const stmt = db.prepare(
        `INSERT OR IGNORE INTO outlook_accounts (id, email, password, client_id, refresh_token, status, imported_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'available', ?, ?)`
    );
    let added = 0;
    transaction(() => {
        for (const r of records) {
            const email = String(r.email || '').trim();
            if (!email) continue;
            const info = stmt.run(crypto.randomUUID(), email,
                encryptField(r.password || ''), r.client_id || '', encryptField(r.refresh_token || ''),
                nowIso(), nowIso());
            if (info.changes > 0) added += 1;
        }
    });
    mirror('outlook_accounts', OUTLOOK_JSON, _outlookRowToJson);
    return { added, total: records.length };
}

// ===================== IMAP =====================
function _imapRowOut(r) {
    if (!r) return r;
    return { ...r, imap_password: decryptField(r.imap_password) };
}

function claimNextImap() {
    initSchema();
    const db = getDb();
    const row = transaction(() => {
        const r = db.prepare("SELECT * FROM imap_accounts WHERE status='available' ORDER BY id LIMIT 1").get();
        if (!r) return null;
        db.prepare("UPDATE imap_accounts SET status='used', use_count=use_count+1, updated_at=? WHERE id=?")
            .run(nowIso(), r.id);
        return { ...r, status: 'used', use_count: (r.use_count || 0) + 1 };
    });
    if (row) mirror('imap_accounts', IMAP_JSON, _imapRowToJson);
    return _imapRowOut(row);
}

function getImapByEmail(email) {
    initSchema();
    return _imapRowOut(getDb().prepare("SELECT * FROM imap_accounts WHERE email=?").get(email));
}

function releaseImap(email, status = 'available', note = '') {
    initSchema();
    getDb().prepare("UPDATE imap_accounts SET status=?, note=?, updated_at=? WHERE email=?")
        .run(status, note, nowIso(), email);
    mirror('imap_accounts', IMAP_JSON, _imapRowToJson);
}

function importImapAccounts(records) {
    initSchema();
    const db = getDb();
    const stmt = db.prepare(
        `INSERT OR IGNORE INTO imap_accounts
         (id, email, imap_password, imap_server, imap_port, imap_username, imap_ssl, imap_mailbox, status, imported_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)`
    );
    let added = 0;
    transaction(() => {
        for (const r of records) {
            const email = String(r.email || '').trim();
            if (!email) continue;
            const info = stmt.run(
                crypto.randomUUID(), email, encryptField(r.imap_password || r.password || ''),
                r.imap_server || r.server || '', parseInt(r.imap_port || r.port, 10) || 993,
                r.imap_username || r.username || email, r.imap_ssl != null ? (r.imap_ssl ? 1 : 0) : (r.use_ssl ? 1 : 0),
                r.imap_mailbox || r.mailbox || 'INBOX', nowIso(), nowIso()
            );
            if (info.changes > 0) added += 1;
        }
    });
    mirror('imap_accounts', IMAP_JSON, _imapRowToJson);
    return { added, total: records.length };
}

// ===================== 域名邮箱（Cloudflare + QQ-IMAP） =====================
function claimNextDomain(email) {
    initSchema();
    const db = getDb();
    const row = transaction(() => {
        const existing = db.prepare("SELECT * FROM domain_accounts WHERE email=?").get(email);
        if (existing) {
            db.prepare("UPDATE domain_accounts SET status='used', use_count=use_count+1, updated_at=? WHERE id=?")
                .run(nowIso(), existing.id);
            return existing;
        }
        const id = crypto.randomUUID();
        db.prepare("INSERT INTO domain_accounts (id, email, status, use_count, imported_at, updated_at) VALUES (?, ?, 'used', 1, ?, ?)")
            .run(id, email, nowIso(), nowIso());
        return { id, email, status: 'used', use_count: 1 };
    });
    mirror('domain_accounts', DOMAIN_JSON, _domainRowToJson);
    return row;
}

function getDomainByEmail(email) {
    initSchema();
    return getDb().prepare("SELECT * FROM domain_accounts WHERE email=?").get(email);
}

function releaseDomain(email, status = 'available', note = '') {
    initSchema();
    getDb().prepare("UPDATE domain_accounts SET status=?, note=?, updated_at=? WHERE email=?")
        .run(status, note, nowIso(), email);
    mirror('domain_accounts', DOMAIN_JSON, _domainRowToJson);
}

function importDomainAccounts(records) {
    initSchema();
    const db = getDb();
    const stmt = db.prepare(
        `INSERT OR IGNORE INTO domain_accounts (id, email, status, imported_at, updated_at) VALUES (?, ?, 'available', ?, ?)`
    );
    let added = 0;
    transaction(() => {
        for (const r of records) {
            const email = String(r.email || '').trim();
            if (!email) continue;
            const info = stmt.run(crypto.randomUUID(), email, nowIso(), nowIso());
            if (info.changes > 0) added += 1;
        }
    });
    mirror('domain_accounts', DOMAIN_JSON, _domainRowToJson);
    return { added, total: records.length };
}

module.exports = {
    initSchema, mirrorAll,
    claimNextOutlook, getOutlookByEmail, releaseOutlook, importOutlookAccounts,
    claimNextImap, getImapByEmail, releaseImap, importImapAccounts,
    claimNextDomain, getDomainByEmail, releaseDomain, importDomainAccounts,
};

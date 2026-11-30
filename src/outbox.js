/**
 * Outbox（缺口⑤"先落库再外发 + 幂等重试"补丁）
 *
 * 模式：外部副作用（HTTP 调用、标记售出、上报等）不直接发——
 *   1. 先把「要做的事 + 稳定 op_id」落库（INSERT OR IGNORE，同 id 重复落不产生第二条）
 *   2. 再执行；成功标 done，失败保持 pending
 *   3. 进程启动时 retryPending()：拿同 op_id 重试 → 外部服务按 op_id 幂等去重，响应丢了也不会重复执行
 *
 * 典型场景：opcinbox markOpcSold（注册成功标记邮箱售出）——之前崩在"建号成功但没标记"
 * 会导致邮箱被重复分配登录同一个老账号。
 */
const { getDb } = require('./store/db');

function _ensureTable() {
    const db = getDb();
    db.exec(`
        CREATE TABLE IF NOT EXISTS outbox (
            op_id      TEXT PRIMARY KEY,
            kind       TEXT NOT NULL,
            payload    TEXT DEFAULT '',
            status     TEXT NOT NULL DEFAULT 'pending',
            attempts   INTEGER NOT NULL DEFAULT 0,
            last_error TEXT DEFAULT '',
            created_at TEXT DEFAULT '',
            updated_at TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
    `);
}

const _now = () => new Date().toISOString();

/**
 * 落库一条外发意图（幂等：同 op_id 只落一次），随后立即尝试执行。
 * @param opId  稳定编号（同业务动作永远同一个 id，重试外部服务按它去重）
 * @param kind  处理器注册名
 * @param payload 任意可 JSON 序列化对象
 * @param handlers { kind: async (payload) => void }
 */
async function enqueue(opId, kind, payload, handlers = {}) {
    _ensureTable();
    const db = getDb();
    db.prepare(`INSERT OR IGNORE INTO outbox (op_id, kind, payload, status, attempts, created_at, updated_at)
                VALUES (?, ?, ?, 'pending', 0, ?, ?)`).run(opId, kind, JSON.stringify(payload || {}), _now(), _now());
    return execute(opId, handlers);
}

/** 执行单条 outbox（幂等：done 直接跳过） */
async function execute(opId, handlers = {}) {
    _ensureTable();
    const db = getDb();
    const row = db.prepare('SELECT * FROM outbox WHERE op_id=?').get(opId);
    if (!row || row.status === 'done') return { ok: true, skipped: true };
    const handler = handlers[row.kind];
    if (!handler) return { ok: false, error: `outbox 无处理器: ${row.kind}` };
    try {
        await handler(JSON.parse(row.payload || '{}'));
        db.prepare("UPDATE outbox SET status='done', attempts=attempts+1, last_error='', updated_at=? WHERE op_id=?").run(_now(), opId);
        return { ok: true };
    } catch (e) {
        db.prepare("UPDATE outbox SET status='pending', attempts=attempts+1, last_error=?, updated_at=? WHERE op_id=?")
            .run(String(e.message || e).substring(0, 300), _now(), opId);
        return { ok: false, error: String(e.message || e) };
    }
}

/** 启动时补投：所有 pending 逐条重试（进程崩过的外部动作在这里补上） */
async function retryPending(handlers = {}) {
    _ensureTable();
    const db = getDb();
    const rows = db.prepare("SELECT op_id FROM outbox WHERE status='pending' ORDER BY created_at").all();
    let ok = 0, fail = 0;
    for (const r of rows) {
        const res = await execute(r.op_id, handlers);
        if (res.ok) ok += 1; else fail += 1;
    }
    return { retried: rows.length, ok, fail };
}

function pendingList() {
    _ensureTable();
    return getDb().prepare("SELECT * FROM outbox WHERE status='pending' ORDER BY created_at").all();
}

module.exports = { enqueue, execute, retryPending, pendingList };

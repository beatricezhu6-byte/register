/**
 * 持久化任务状态机（缺口③⑤补丁：显式状态机 + 崩溃可核对/可续跑）
 *
 * 每个注册任务一行：稳定 task_id + 当前 step + 心跳。
 * - 落库时机：每个关键步骤边界（领邮箱/提交验证码/填资料/绑卡）先写库再继续 →
 *   进程崩了能知道"死在哪一步、占了哪些资源"
 * - reconcile()：启动时扫 running 且心跳超时的任务 →
 *   email（未过 otp_submitted）释放回池可复用；card（未过 card_submitted）归还卡池；
 *   越过 otp/card 提交点的不自动回收（账号可能已建成/卡可能已扣），标记 review 留人核
 * - 配合 muse_accounts.task_id 唯一索引 → "同一结果不能记两次"
 */
const { getDb } = require('../store/db');

function _ensureTable() {
    const db = getDb();
    db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
            task_id      TEXT PRIMARY KEY,
            kind         TEXT DEFAULT '',
            index_num    INTEGER DEFAULT 0,
            step         TEXT DEFAULT '',
            status       TEXT NOT NULL DEFAULT 'running',
            email        TEXT DEFAULT '',
            email_source TEXT DEFAULT '',
            card_id      TEXT DEFAULT '',
            result       TEXT DEFAULT '',
            payload      TEXT DEFAULT '',
            created_at   TEXT DEFAULT '',
            updated_at   TEXT DEFAULT '',
            heartbeat    TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, heartbeat);
    `);
}

const _now = () => new Date().toISOString();

/** 建任务（稳定编号：kind-index-时间戳；同一次运行唯一） */
function createTask(kind, index, extra = {}) {
    _ensureTable();
    const db = getDb();
    const taskId = `${kind}-${index}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    db.prepare(`INSERT INTO tasks (task_id, kind, index_num, step, status, payload, created_at, updated_at, heartbeat)
                VALUES (?, ?, ?, 'created', 'running', ?, ?, ?, ?)`)
        .run(taskId, kind, index || 0, JSON.stringify(extra || {}), _now(), _now(), _now());
    return { taskId, kind, index };
}

/** 推进步骤（每次调用都刷新心跳；patch 可带 email/email_source/card_id/result） */
function step(taskId, stepName, patch = {}) {
    _ensureTable();
    const db = getDb();
    db.prepare(`UPDATE tasks SET step=?, email=?, email_source=?, card_id=?, result=?,
                updated_at=?, heartbeat=? WHERE task_id=?`)
        .run(
            stepName,
            patch.email != null ? patch.email : _field(taskId, 'email'),
            patch.emailSource != null ? patch.emailSource : _field(taskId, 'email_source'),
            patch.cardId != null ? patch.cardId : _field(taskId, 'card_id'),
            patch.result != null ? String(patch.result) : _field(taskId, 'result'),
            _now(), _now(), taskId
        );
}

function _field(taskId, name) {
    const row = getDb().prepare(`SELECT ${name} FROM tasks WHERE task_id=?`).get(taskId);
    return row ? (row[name] || '') : '';
}

function get(taskId) {
    _ensureTable();
    return getDb().prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId);
}

/** 收尾（成功/失败都算终态，崩溃核对不再碰它） */
function finish(taskId, status, result = '') {
    _ensureTable();
    getDb().prepare("UPDATE tasks SET status=?, result=?, updated_at=?, heartbeat=? WHERE task_id=?")
        .run(status || 'done', String(result || ''), _now(), _now(), taskId);
}

/**
 * 崩溃核对：扫 running 且心跳超时(staleSeconds)的任务。
 * 安全回收：email 未过 otp_submitted → 释放回池；card 未过 card_submitted → 归还卡池。
 * 不可自动回收（已过提交点）→ 标 'review' 留人核。
 */
function reconcile({ staleSeconds = 1800, releaseEmailFn, releaseCardFn } = {}) {
    _ensureTable();
    const db = getDb();
    const cutoff = new Date(Date.now() - staleSeconds * 1000).toISOString();
    const stale = db.prepare("SELECT * FROM tasks WHERE status='running' AND heartbeat < ? ORDER BY created_at").all(cutoff);
    const actions = [];
    for (const t of stale) {
        const safeSteps = ['created', 'email_claimed', 'email_submitted', 'otp_page'];
        const canReleaseEmail = t.email && safeSteps.includes(t.step);
        const canReleaseCard = t.card_id && ['created', 'email_claimed', 'email_submitted', 'otp_page', 'profile_done', 'card_claimed'].includes(t.step);
        try {
            if (canReleaseEmail && typeof releaseEmailFn === 'function') {
                releaseEmailFn(t.email, t.email_source);
                actions.push({ taskId: t.task_id, action: 'email_released', email: t.email });
            }
            if (canReleaseCard && typeof releaseCardFn === 'function') {
                releaseCardFn(t.card_id);
                actions.push({ taskId: t.task_id, action: 'card_released', cardId: t.card_id });
            }
            const needsReview = (t.email && !canReleaseEmail) || (t.card_id && !canReleaseCard);
            db.prepare("UPDATE tasks SET status=?, result=?, updated_at=?, heartbeat=? WHERE task_id=?")
                .run(needsReview ? 'review' : 'interrupted', needsReview ? '资源已过提交点，需人工核对' : '进程中断，资源已回收', _now(), _now(), t.task_id);
        } catch (e) {
            actions.push({ taskId: t.task_id, action: 'reconcile_error', error: e.message });
        }
    }
    return { scanned: stale.length, actions };
}

function stats() {
    _ensureTable();
    const rows = getDb().prepare('SELECT status, COUNT(*) n FROM tasks GROUP BY status').all();
    return Object.fromEntries(rows.map(r => [r.status, r.n]));
}

module.exports = { createTask, step, finish, get, reconcile, stats };

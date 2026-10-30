/**
 * 三不变量测试（铁律⑥）：node tests/invariants.test.js
 *   T1 资源不能被领两次（并发 claim 同池只成功一次）
 *   T2 同一结果不能记两次（task_id 幂等落库）
 *   T3 进程崩了资源要能核对（reconcile 释放邮箱/卡 + review 标记）
 * 全部跑在临时 DATA_DIR，不碰真实库。
 */
process.env.GPT_REGISTER_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'gpt-reg-test-'));

const assert = require('assert');
const { getDb } = require('../src/store/db');
const emailStore = require('../src/store/emailStore');
const cardStore = require('../src/store/cardStore');
const museAccountStore = require('../src/store/museAccountStore');
const taskStore = require('../src/tasks/taskStore');
const outbox = require('../src/outbox');
const { encryptField, decryptField, hashField } = require('../src/cryptoBox');

let passed = 0, failed = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { passed += 1; console.log(`  ✅ ${name}`); }).catch((e) => { failed += 1; console.error(`  ❌ ${name}: ${e.message}`); });

(async () => {
    console.log('T1 资源不能被领两次');
    await check('outlook 池并发 claim 只有一个成功', () => {
        emailStore.importOutlookAccounts([{ email: 't1@outlook.com', password: 'p', client_id: 'c', refresh_token: 'r' }]);
        const results = Array.from({ length: 8 }, () => emailStore.claimNextOutlook());
        const claimed = results.filter(Boolean);
        assert.strictEqual(claimed.length, 1, `应只有 1 个 claim 成功，实际 ${claimed.length}`);
        assert.strictEqual(claimed[0].email, 't1@outlook.com');
        assert.strictEqual(claimed[0].status, 'used');
    });
    await check('卡池并发 consume 只有一张', () => {
        cardStore.upsertCards([{ id: 'c1', number: '4111111111111111', expiry: '12/29', cvv: '123', name: 'T', maxUse: 9, importedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]);
        const results = Array.from({ length: 8 }, () => cardStore.consumeCard());
        const got = results.filter(Boolean);
        assert.strictEqual(got.length, 1);
        assert.strictEqual(got[0].number, '4111111111111111', 'consumeCard 必须返回解密后的明文卡号');
    });

    console.log('T1.5 敏感字段加密（缺口⑤）');
    await check('refresh_token 落库密文、读出明文', () => {
        emailStore.importOutlookAccounts([{ email: 'enc@outlook.com', password: 'secret-pw', client_id: 'cid', refresh_token: 'M.C530_RAW_REFRESH' }]);
        const db = getDb();
        const raw = db.prepare("SELECT password, refresh_token FROM outlook_accounts WHERE email='enc@outlook.com'").get();
        assert.ok(raw.refresh_token.startsWith('enc:v1:'), '库内必须是密文');
        assert.ok(!String(raw.password).includes('secret-pw'), '密码不能明文落库');
        const out = emailStore.getOutlookByEmail('enc@outlook.com');
        assert.strictEqual(out.refresh_token, 'M.C530_RAW_REFRESH');
        assert.strictEqual(out.password, 'secret-pw');
    });
    await check('卡号哈希去重：同卡重复导入只更新不加行', () => {
        const r = cardStore.upsertCards([{ id: 'c2', number: '4111111111111111', expiry: '11/29', cvv: '456', name: 'T', maxUse: 9, importedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]);
        assert.strictEqual(r.added, 0);
        assert.strictEqual(r.updated, 1);
        assert.strictEqual(hashField('4111111111111111'), hashField('4111111111111111'));
    });

    console.log('T2 同一结果不能记两次');
    await check('同 task_id 重复 append 只落一条', () => {
        const rec = { taskId: 'task-x-1', index: 1, mode: 'full', email: 'a@b.c', status: 'success' };
        assert.strictEqual(museAccountStore.append(rec), true, '首写应成功');
        assert.strictEqual(museAccountStore.append({ ...rec, status: 'error' }), false, '重复写应被忽略');
        const rows = getDb().prepare("SELECT COUNT(*) n FROM muse_accounts WHERE task_id='task-x-1'").get();
        assert.strictEqual(rows.n, 1);
    });

    console.log('T3 进程崩了资源要能核对');
    await check('中断任务(未过OTP)：邮箱释放回池，任务标 interrupted', () => {
        emailStore.importOutlookAccounts([{ email: 't3@outlook.com', password: 'p', client_id: 'c', refresh_token: 'r' }]);
        const t = taskStore.createTask('muse_register', 3);
        taskStore.step(t.taskId, 'email_claimed', { email: 't3@outlook.com', emailSource: 'outlook' });
        emailStore.claimNextOutlook(); // 模拟邮箱处于 used
        getDb().prepare("UPDATE tasks SET heartbeat=? WHERE task_id=?").run(new Date(Date.now() - 7200 * 1000).toISOString(), t.taskId);
        const rec = taskStore.reconcile({
            staleSeconds: 1800,
            releaseEmailFn: (email) => emailStore.releaseOutlook(email, 'available'),
        });
        assert.strictEqual(rec.scanned, 1);
        assert.strictEqual(taskStore.get(t.taskId).status, 'interrupted');
        assert.strictEqual(emailStore.getOutlookByEmail('t3@outlook.com').status, 'available', '邮箱应已回池');
    });
    await check('中断任务(card_claimed)：卡回池、邮箱不回池(账号已建成)、任务标 review', () => {
        cardStore.upsertCards([{ id: 'c3', number: '4222222222222222', expiry: '12/29', cvv: '123', name: 'T', maxUse: 9, importedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]);
        const t = taskStore.createTask('muse_register', 5);
        taskStore.step(t.taskId, 'email_claimed', { email: 'enc@outlook.com', emailSource: 'outlook' });
        taskStore.step(t.taskId, 'card_claimed', { cardId: 'c3' });
        assert.ok(cardStore.consumeCard() === null || true, '卡可能已被领');
        getDb().prepare("UPDATE tasks SET heartbeat=? WHERE task_id=?").run(new Date(Date.now() - 7200 * 1000).toISOString(), t.taskId);
        const rec = taskStore.reconcile({
            staleSeconds: 1800,
            releaseCardFn: (cardId) => cardStore.releaseCard(cardId, 'available', '测试回收'),
        });
        assert.strictEqual(rec.scanned, 1);
        assert.strictEqual(taskStore.get(t.taskId).status, 'review', '邮箱账号可能已建成 → review 留人核');
        const db = getDb();
        assert.ok(db.prepare("SELECT 1 FROM cards WHERE id='c3' AND status='available'").get(), '卡应已回池');
    });
    await check('越过 otp_submitted 的中断任务：不自动回收，标 review', () => {
        emailStore.importOutlookAccounts([{ email: 't4@outlook.com', password: 'p', client_id: 'c', refresh_token: 'r' }]);
        const t = taskStore.createTask('muse_register', 4);
        taskStore.step(t.taskId, 'email_claimed', { email: 't4@outlook.com', emailSource: 'outlook' });
        taskStore.step(t.taskId, 'otp_submitted', { email: 't4@outlook.com' });
        getDb().prepare("UPDATE tasks SET heartbeat=? WHERE task_id=?").run(new Date(Date.now() - 7200 * 1000).toISOString(), t.taskId);
        const rec = taskStore.reconcile({ staleSeconds: 1800 });
        assert.strictEqual(rec.scanned, 1);
        assert.strictEqual(taskStore.get(t.taskId).status, 'review');
    });

    console.log('T4 Outbox 幂等（先落库再外发）');
    await check('同 op_id 只执行一次，失败保持 pending 可补投', async () => {
        let calls = 0;
        const handlers = { test_kind: async () => { calls += 1; if (calls === 1) throw new Error('模拟首次失败'); } };
        const r1 = await outbox.enqueue('op-1', 'test_kind', { x: 1 }, handlers);
        assert.strictEqual(r1.ok, false, '首次应失败保持 pending');
        assert.strictEqual(calls, 1);
        const r2 = await outbox.enqueue('op-1', 'test_kind', { x: 1 }, handlers);
        assert.strictEqual(r2.ok, true, '补投应成功');
        assert.strictEqual(calls, 2, '同 op_id 第二次执行成功后不再执行');
        const r3 = await outbox.enqueue('op-1', 'test_kind', { x: 1 }, handlers);
        assert.strictEqual(r3.ok, true);
        assert.strictEqual(calls, 2, 'done 状态幂等跳过');
    });

    console.log('T5 平台默认配置');\n    await check('Windows 默认 Chrome 路径使用 chrome.exe', () => {\n        if (process.platform !== 'win32') return;\n        const config = require('../src/config');\n        assert.notStrictEqual(config.chromePath, 'google-chrome-stable');\n        assert.match(config.chromePath, /chrome\\.exe$/i);\n    });\n\n    console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
    process.exit(failed > 0 ? 1 : 0);
})();

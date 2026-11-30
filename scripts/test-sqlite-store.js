/* SQLite 数据层全链路测试（临时目录，不碰真实数据） */
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const TEST_DIR = process.env.GPT_REGISTER_DATA_DIR;
const pool = require('../src/paymentCardPool');
const museStore = require('../src/store/museAccountStore');

(async () => {
    // ===== 1. 老数据迁移 =====
    const migrated = museStore.list();
    console.log(`1) muse 记录迁移: ${migrated.length} 条`);
    assert(migrated.length >= 3, 'muse 迁移数量不对');
    assert(migrated[0].email.includes('@'), '迁移记录字段映射错误');
    assert(migrated.some(r => r.invite && r.invite.code), 'invite 子对象映射错误');

    const cards = pool.listCards();
    console.log(`2) 卡池迁移: ${cards.length} 张，脱敏检查 last4=${cards[0].last4}`);
    assert.strictEqual(cards.length, 3);
    assert(!JSON.stringify(cards).includes('4111111111111111'), '脱敏泄漏完整卡号！');

    // ===== 2. 导入（含错误行） =====
    const imp = pool.importCards([
        '4111111111111111----12/28----123----Test One----1 A St----NY----NY----10001', // 重复 → updated
        '5555555555554444----09/27----321----Test Four----4 D St----SF----CA----94102', // 新卡
        'badline----xx', // 错误行
        '# 注释行',
    ].join('\n'), 5);
    console.log(`3) 导入: added=${imp.added} updated=${imp.updated} errors=${imp.errors.length}`);
    assert.strictEqual(imp.added, 1);
    assert.strictEqual(imp.updated, 1);
    assert.strictEqual(imp.errors.length, 1);
    // 重复导入保留用量：把 card_test1 用到 1 次再重复导入，useCount 应仍在
    pool.releaseCard('card_test1', 'success');
    pool.importCards('4111111111111111----12/28----123----Test One----1 A St----NY----NY----10001');
    const t1 = pool.listCards().find(c => c.id === 'card_test1');
    assert.strictEqual(t1.useCount, 1, '重复导入应保留用量统计');
    console.log(`4) 重复导入保留用量: useCount=${t1.useCount} ✓`);

    // ===== 3. 进程内并发领卡（8 个并发抢 3 张可用） =====
    const claims = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve(pool.consumeCard())));
    const got = claims.filter(Boolean);
    const ids = got.map(c => c.id);
    assert.strictEqual(new Set(ids).size, ids.length, '并发领到重复卡！');
    console.log(`5) 进程内并发领卡: ${got.length} 张到手，id 全部唯一 ✓（可用卡应=3，test1 已 in_use 前被领走1次…实际看池）`);

    // 释放所有 in_use，恢复干净状态
    for (const c of pool.listCards().filter(c => c.status === 'in_use')) {
        pool.releaseCard(c.id, 'failed');
    }

    // ===== 4. muse 追加 + 镜像 =====
    const before = museStore.list().length;
    museStore.append({
        index: 99, mode: 'api', at: new Date().toISOString(),
        email: 'concurrency-test@example.com', status: 'api_success',
        finalUrl: '/access', accessToken: 'TESTTOKEN', accountId: '999',
        ownInviteCode: '', invite: { code: 'YOUR_MUSE_INVITE_CODE', status: 'ok' },
    });
    const after = museStore.list();
    assert.strictEqual(after.length, before + 1, '追加失败');
    assert.strictEqual(after[after.length - 1].invite.code, 'YOUR_MUSE_INVITE_CODE');

    // ===== 5. 镜像 JSON 校验 =====
    const mirrorCards = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'payment-cards.json'), 'utf8'));
    assert(Array.isArray(mirrorCards) && mirrorCards.length >= 4, '卡池镜像不同步');
    const mirrorMuse = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'muse-accounts.json'), 'utf8'));
    assert.strictEqual(mirrorMuse.length, after.length, 'muse 镜像不同步');
    assert(mirrorMuse[mirrorMuse.length - 1].accessToken === 'TESTTOKEN', 'muse 镜像字段映射错误');
    // 语义保真：剥掉空串/空值后与原 JSON 逐条一致（迁移只规范化空字段，不丢任何真实数据）
    const strip = (list) => list.map(r => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== '' && v !== null && v !== undefined)));
    const original = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'muse-accounts.orig.json'), 'utf8'));
    const strippedBefore = JSON.stringify(strip(original));
    const strippedAfter = JSON.stringify(strip(mirrorMuse.slice(0, original.length)));
    assert.strictEqual(strippedAfter, strippedBefore, '迁移改变了真实数据！');
    console.log(`6) 镜像同步 + 迁移保真: cards=${mirrorCards.length} muse=${mirrorMuse.length}，剥空字段后与原数据逐条一致 ✓`);

    // ===== 6. DB 文件就位 =====
    assert(fs.existsSync(path.join(TEST_DIR, 'gpt-register.db')), 'DB 文件未创建');
    console.log(`7) gpt-register.db 就位 ✓`);

    console.log('\n全部通过 ✅');
})().catch(e => { console.error('测试失败:', e); process.exit(1); });

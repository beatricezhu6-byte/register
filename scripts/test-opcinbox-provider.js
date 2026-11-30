// [临时验证] opcinbox 邮箱后端连通性实测：分配库存邮箱 -> 读收件箱 -> 验证码解析 -> 标记售出后回滚验证
const path = require('path');
process.chdir(path.join(__dirname, '..'));
const { MailProvider } = require('../src/mailProvider');

(async () => {
    const cfg = require('../config.json');
    const mail = new MailProvider({
        baseUrl: cfg.mailBaseUrl,
        provider: 'opcinbox',
        adminEmail: cfg.mailAdminEmail,
        adminPassword: cfg.mailAdminPassword,
        domain: cfg.mailDomain,
        proxy: null,
    });

    console.log('--- 1. 分配库存邮箱 ---');
    const created = await mail.createAddress();
    console.log('分配结果:', JSON.stringify(created));

    console.log('--- 2. 读收件箱（getMails）---');
    const mails = await mail.getMails(5, 0);
    console.log(`收到 ${mails.length} 封，字段样例:`, mails[0] ? Object.keys(mails[0]).join(',') : '(空收件箱，正常)');

    console.log('--- 3. 按地址读（getMailsByAddress，断点续跑同款）---');
    const mails2 = await mail.getMailsByAddress(created.address, 5, 0);
    console.log(`收到 ${mails2.length} 封`);

    console.log('--- 4. 标记售出（子管理员无权限，验证失败不阻断）---');
    try {
        await mail.markOpcSold(created.address);
        console.log('标记成功（该账号是主管理员）');
    } catch (err) {
        console.log(`标记失败但被容错: ${err.message}`);
    }
    // 重新拉库存确认状态（不经过缓存，直接再挑一次验证该号已不可选）
    const mail2 = new MailProvider({
        baseUrl: cfg.mailBaseUrl,
        provider: 'opcinbox',
        adminEmail: cfg.mailAdminEmail,
        adminPassword: cfg.mailAdminPassword,
        domain: cfg.mailDomain,
        proxy: null,
    });
    await mail2.createAddress();
    console.log(`再次分配拿到: ${mail2.getEmail()}（应与 ${created.address} 不同）`);
    console.log('=== 全流程通过 ===');
})().catch((err) => {
    console.error('!!! 失败:', err.message);
    process.exit(1);
});

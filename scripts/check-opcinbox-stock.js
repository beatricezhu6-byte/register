// [临时验证] 查 opcinbox 库存里指定邮箱的状态（是否已标记售出/烧毁）
const path = require('path');
process.chdir(path.join(__dirname, '..'));
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const cfg = require('../config.json');

const TARGET = process.argv[2] || 'your-account@opcinbox.com';

const withRetry = async (fn, times = 5) => {
    for (let i = 1; i <= times; i++) {
        try { return await fn(); } catch (e) {
            if (i === times) throw e;
            await new Promise(r => setTimeout(r, 2000 * i));
        }
    }
};

(async () => {
    const agent = new HttpsProxyAgent(`http://${cfg.proxyHost}:${cfg.proxyPort}`);
    const login = await withRetry(() => axios.post(`${cfg.mailBaseUrl}/api/login`, {
        email: cfg.mailAdminEmail,
        password: cfg.mailAdminPassword,
    }, { httpAgent: agent, httpsAgent: agent, timeout: 60000 }));
    const token = login.data.token;
    const res = await withRetry(() => axios.get(`${cfg.mailBaseUrl}/api/admin/accounts`, {
        headers: { 'x-token': token },
        httpAgent: agent, httpsAgent: agent, timeout: 60000,
    }));
    const accounts = Array.isArray(res.data) ? res.data : (res.data.accounts || res.data.data || []);
    console.log(`库存共 ${accounts.length} 条，字段: ${accounts[0] ? Object.keys(accounts[0]).join(',') : '(空)'}`);
    const sold = accounts.filter(a => a.sold_at || a.mark_sold).length;
    console.log(`已标记售出/烧毁: ${sold}，未标记: ${accounts.length - sold}`);
    const hit = accounts.find(a => (a.email || a.address || '').toLowerCase() === TARGET.toLowerCase());
    if (hit) {
        console.log(`目标 ${TARGET} 状态: ${JSON.stringify(hit)}`);
        console.log(`判定: ${hit.sold_at || hit.mark_sold ? '已标记（不应被分配）' : '未标记——这就是它被再次分配的原因'}`);
    } else {
        console.log(`目标 ${TARGET} 不在库存列表中`);
    }
    // 顺带列几个未标记的号，看看池子里还剩什么
    const avail = accounts.filter(a => !a.sold_at && !a.mark_sold).slice(0, 10).map(a => a.email || a.address);
    console.log(`未标记样例(前10): ${avail.join(', ')}`);
})().catch((err) => {
    console.error('失败:', err.message);
    process.exit(1);
});

/**
 * 生成打包用种子配置 config.seed.json（构建前运行：node scripts/make-seed.js）
 * - 来源：本地 config.json（含真实接码/邮箱 key，随 exe 分发——这就是"发给别人用"的用途）
 * - 清理：代理清空（目标机器没有你的本地 Clash）、muse 轮换关掉、chromePath 留空（运行时自动填 Edge）
 * - 保留：reportWebhook（为空则回传静默不启用）
 * 注意：config.seed.json 含真实密钥，已在 .gitignore，切勿提交
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'config.json');
const dst = path.join(root, 'config.seed.json');

if (!fs.existsSync(src)) {
    console.error('[make-seed] config.json 不存在，无法生成种子');
    process.exit(1);
}

const config = JSON.parse(fs.readFileSync(src, 'utf8'));

const seed = {
    ...config,
    // 目标机器没有本地 Clash：直连（对方要挂代理自己在配置里加）
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    proxyPassword: '',
    // 目标机器没有 Clash 命名管道：关掉轮换，避免每次无谓等待
    museRotateProxy: false,
    museProxyGroup: '',
    museClashConfigDir: '',
    // 留空 → 首次启动自动检测 Edge 绝对路径填入
    chromePath: '',
    edgePath: '',
    // 回传开关：本地 config.json 里配了才带走
    reportWebhook: String(config.reportWebhook || ''),
};

fs.writeFileSync(dst, `${JSON.stringify(seed, null, 2)}\n`, 'utf8');
console.log(`[make-seed] 已生成 config.seed.json（reportWebhook=${seed.reportWebhook ? '已配置' : '空（回传未启用）'}，代理已清空）`);

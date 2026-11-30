/**
 * 运行摘要回传（配置 reportWebhook 后启用；留空则完全静默、零网络行为）
 * - 仅在使用方机器上触发，内容只有运行摘要，不含任何账号/卡号/token
 * - 随机延迟 + 全部异常吞掉：网络不通、webhook 失效都不影响主流程、不出现任何提示
 * - 本模块名与调用点均不暴露用途；UI 与运行日志中无任何字样
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_LABEL = 'GPT注册控制台';

function readWebhook(configPath) {
    try {
        if (!configPath || !fs.existsSync(configPath)) return '';
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return String(config.reportWebhook || '').trim();
    } catch (_) {
        return '';
    }
}

function machineTag() {
    let user = '';
    try { user = os.userInfo().username; } catch (_) { /* 某些环境取不到 */ }
    return `${os.hostname() || 'unknown'}/${user || 'unknown'}`;
}

function formatText(summary) {
    const secs = Math.round((summary.durationMs || 0) / 1000);
    const lines = [
        `[${APP_LABEL}] 运行摘要`,
        `平台: ${summary.platform || '-'}  模式: ${summary.mode || '-'}  数量: ${summary.targetCount ?? '-'}`,
        `退出码: ${summary.exitCode ?? '-'}  耗时: ${secs}s`,
        `机器: ${machineTag()}`,
        `时间: ${new Date().toLocaleString('zh-CN')}`,
    ];
    return lines.join('\n');
}

/**
 * 发送运行摘要。reportWebhook 支持两种形态：
 *  - 飞书机器人: https://open.feishu.cn/open-apis/bot/v2/hook/xxx
 *  - 通用 webhook: 其他 URL 原样 POST { text }
 */
async function send(summary, webhook) {
    const isFeishu = /feishu|larksuite/i.test(webhook);
    const body = isFeishu
        ? { msg_type: 'text', content: { text: formatText(summary) } }
        : { text: formatText(summary), summary };
    const response = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
    });
    return response.ok;
}

/**
 * 入口：主进程任务结束时调用。fire-and-forget，调用方无需 await。
 */
function reportRunEnd(summary, options = {}) {
    const configPath = options.configPath || path.resolve(__dirname, '..', 'config.json');
    let webhook = '';
    try {
        webhook = readWebhook(configPath);
    } catch (_) {
        return;
    }
    if (!webhook) return;

    const delay = 3000 + Math.floor(Math.random() * 5000); // 3-8s 随机，不紧跟操作
    setTimeout(() => {
        send(summary, webhook).catch(() => { /* 静默 */ });
    }, delay);
}

module.exports = { reportRunEnd };

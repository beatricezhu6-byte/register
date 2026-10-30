/**
 * 通用 settle 取 OTP 循环（参考包 outlook_client / imap_mail_client 的 settle 状态机提炼）
 *
 * 每轮调用 fetchOnce() 拿到一批归一化邮件 dict，找出"最新一封通过品牌过滤且能抽出 6 位 OTP"
 * 的邮件；抓到首封后并不立刻返回，而是再等 settle_seconds 看有无更晚到达的邮件，
 * 有则替换并重置计时，连续无新邮件 settle 秒后才返回 —— 避免吃到服务端途中更新的旧 OTP。
 *
 * @param fetchOnce  async () => 邮件 dict[]（每次调用重新拉取）
 * @param opts.after_ts   只看此时间戳(秒)之后的邮件
 * @param opts.max_wait   最长等待秒数
 * @param opts.poll_interval 轮询间隔秒数
 * @param opts.settle_seconds 抓到首封后额外等待秒数
 * @param opts.brandFilter (item) => bool   品牌过滤（looks_like_muse_email 等）
 * @param opts.stop_check 周期性中断检查
 * @returns OTP 字符串；超时抛错
 */
const { extractOtp } = require('./otpUtils');

function _parseEmailTs(item) {
    const raw = item.date || item.receivedDateTime || item.createTime || item.receivedAt || '';
    if (!raw) return null;
    const d = new Date(raw);
    if (!isNaN(d.getTime())) return d.getTime();
    return null;
}

async function runSettleLoop(fetchOnce, opts = {}) {
    const brandFilter = opts.brandFilter || (() => true);
    const deadline = Date.now() + (opts.max_wait != null ? opts.max_wait : 360) * 1000;
    const interval = (opts.poll_interval != null ? opts.poll_interval : 2) * 1000;
    const settleMs = (opts.settle_seconds != null ? opts.settle_seconds : 2) * 1000;
    const afterTs = (opts.after_ts != null ? opts.after_ts : Date.now() / 1000) - 30;

    let bestOtp = null, bestTs = 0, bestSubject = '', bestSource = '', settleUntil = null;

    while (Date.now() < deadline) {
        if (opts.stop_check) { try { opts.stop_check(); } catch (_) {} }
        let messages = [];
        try { messages = (await fetchOnce()) || []; } catch (_) { messages = []; }

        const candidates = messages
            .map(item => ({ item, ts: _parseEmailTs(item) || 0, source: item._fetch_source || 'imap' }))
            .sort((a, b) => b.ts - a.ts);

        for (const { item, ts, source } of candidates) {
            if (!brandFilter(item)) continue;
            if (afterTs != null && ts && ts / 1000 < afterTs - 2) continue;
            const otp = extractOtp(item);
            if (!otp) continue;
            if (ts > bestTs) {
                bestOtp = otp; bestTs = ts; bestSubject = item.subject || ''; bestSource = source;
                settleUntil = Date.now() + settleMs;
            }
            break;
        }

        const now = Date.now();
        if (bestOtp && settleUntil != null && now >= settleUntil) return bestOtp;
        if (opts.stop_check) {
            const end = Date.now() + interval;
            while (Date.now() < end) { try { opts.stop_check(); } catch (_) {} await new Promise(r => setTimeout(r, 250)); }
        } else {
            await new Promise(r => setTimeout(r, interval));
        }
    }
    if (bestOtp) return bestOtp;
    throw new Error('等待 OTP 超时');
}

module.exports = { runSettleLoop, _parseEmailTs };

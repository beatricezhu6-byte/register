/**
 * 条件轮询 waitFor（铁律④"用条件等待替代固定 sleep"）
 *
 * 用法：waitFor(page, () => 页面满足某条件, { timeout, desc })
 * - 条件每 interval 检查一次，满足即返回（比固定 sleep 快、且不因页面慢而不够等）
 * - soft=true：超时不抛错返回 false（流程照旧，等价原 sleep 行为但条件满足可提前通过）
 * - soft=false：超时抛错（用于"等不到就该失败"的场景）
 */
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(page, conditionFn, opts = {}) {
    const timeout = opts.timeout != null ? opts.timeout : 15000;
    const interval = opts.interval != null ? opts.interval : 500;
    const soft = opts.soft !== false;
    const desc = opts.desc || 'condition';
    const deadline = Date.now() + timeout;
    let lastErr = null;
    while (Date.now() < deadline) {
        try {
            const v = await conditionFn(page);
            if (v) return v;
        } catch (e) {
            lastErr = e; // 页面跳转瞬间 evaluate 可能报 Execution context destroyed，继续轮询
        }
        await SLEEP(interval);
    }
    if (soft) return false;
    throw new Error(`waitFor 超时(${Math.round(timeout / 1000)}s): ${desc}${lastErr ? ` | last=${String(lastErr.message).substring(0, 120)}` : ''}`);
}

/** 等页面文本命中正则（finalJudge 类场景） */
function waitForText(page, rx, opts = {}) {
    return waitFor(page, async (p) => {
        const text = await p.evaluate(() => (document.body ? document.body.innerText : ''));
        return rx.test(text);
    }, { desc: `text ${rx}`, ...opts });
}

/** 等选择器出现且可见 */
function waitForSelector(page, selector, opts = {}) {
    return waitFor(page, async (p) => {
        const el = await p.$(selector);
        if (!el) return false;
        return p.evaluate((e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length), el);
    }, { desc: `selector ${selector}`, ...opts });
}

/** 等 URL 命中正则（跳转类场景） */
function waitForUrl(page, rx, opts = {}) {
    return waitFor(page, (p) => rx.test(String(p.url() || '')), { desc: `url ${rx}`, ...opts });
}

module.exports = { waitFor, waitForText, waitForSelector, waitForUrl };

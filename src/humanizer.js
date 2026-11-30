/**
 * 行为拟人引擎（通用控制台·行为生物特征层）
 *
 * 目标：把「鼠标轨迹 / 停顿 / 滚动 / 闲晃」从「直线匀速」升级成「贝塞尔曲线 + 加速度曲线 + 微抖动 + 过冲回正」，
 *       覆盖反爬机制排名里的「④ 行为生物特征」层（银行/电商据此判人机）。
 *
 * 设计：
 * - 纯函数 + 只依赖传入的 page.mouse，无任何项目内耦合，任何站点/任何脚本都能 require 复用。
 * - 所有轨迹用 moveMouseHuman 单漏斗；旧 humanClick / trustedClick 改一行即可受益（见 muse-register.js）。
 * - 速度模型：首尾慢、中间快（正弦缓动），更接近真实手抖；每几步才 sleep 一次降低开销。
 */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);
const randInt = (min, max) => Math.floor(rand(min, max + 1));

/** 三次贝塞尔取点 */
function cubicBezier(t, a, b, c, d) {
    const mt = 1 - t;
    return mt * mt * mt * a + 3 * mt * mt * t * b + 3 * mt * t * t * c + t * t * t * d;
}

/**
 * 生成从 from 到 to 的拟人路径点：
 * - 两个随机控制点 → 曲线而非直线
 * - 逐点微抖动（±1px 级）→ 手抖噪声
 * - 默认带轻微过冲再回正 → 像人瞄准
 */
function buildPath(from, to, opts = {}) {
    const cx1 = rand(from.x, to.x);
    const cy1 = rand(from.y - 90, from.y + 90);
    const cx2 = rand(from.x, to.x);
    const cy2 = rand(to.y - 90, to.y + 90);
    const steps = randInt(opts.minSteps || 18, opts.maxSteps || 34);
    const overshoot = opts.overshoot === false ? 0 : rand(2, 9);
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        let x = cubicBezier(t, from.x, cx1, cx2, to.x);
        let y = cubicBezier(t, from.y, cy1, cy2, to.y);
        x += rand(-1.3, 1.3);
        y += rand(-1.3, 1.3);
        pts.push({ x, y });
    }
    if (overshoot) {
        const dirx = Math.sign(to.x - from.x) || 1;
        const diry = Math.sign(to.y - from.y) || 1;
        pts.push({ x: to.x + dirx * overshoot, y: to.y + diry * overshoot });
        pts.push({ x: to.x, y: to.y });
    }
    return pts;
}

/**
 * 拟人移动鼠标：沿贝塞尔路径逐点移动，首尾慢中间快 + 微停顿。
 * page.mouse.position 取当前位置；取不到就用视口内随机点当起点。
 */
async function moveMouseHuman(page, x, y, opts = {}) {
    const vp = (page.viewport && page.viewport()) || { width: 1280, height: 900 };
    let from = { x: rand(0, vp.width), y: rand(0, vp.height) };
    try { const pos = page.mouse.position && page.mouse.position(); if (pos) from = { x: pos.x, y: pos.y }; } catch (_) { /* ignore */ }
    const path = buildPath(from, { x, y }, opts);
    for (let i = 0; i < path.length; i += 1) {
        const p = path[i];
        try { await page.mouse.move(Math.round(p.x), Math.round(p.y)); } catch (_) { /* ignore */ }
        const t = i / path.length;
        const ease = Math.sin(t * Math.PI); // 0 首尾，1 中间
        const delay = rand(2, 7) + (1 - ease) * rand(3, 11);
        await sleep(i % 3 === 0 ? delay : delay * 0.5);
    }
    await sleep(rand(20, 90)); // 落指后的微小停留
}

/**
 * 拟人停顿：偏向短、偶发长（平方偏斜分布），避免「每个间隔都一样」的机器感。
 */
function naturalDelay(min, max) {
    const u = Math.random();
    const skewed = Math.pow(u, 2.2);
    return Math.round(min + skewed * (max - min));
}

/**
 * 拟人滚动：分多段、每段随机步长 + 段间停顿，方向可选 up/down。
 */
async function humanScroll(page, opts = {}) {
    const dir = opts.direction === 'up' ? -1 : 1;
    const total = opts.amount || randInt(120, 420);
    let remaining = total;
    while (remaining > 0) {
        const chunk = Math.min(remaining, randInt(30, 110));
        try { await page.mouse.wheel({ deltaY: dir * chunk }); } catch (_) { /* ignore */ }
        remaining -= chunk;
        await sleep(rand(40, 170));
    }
}

/**
 * 拟人闲晃：曲线路径小移动 + 偶发滚动，制造「非零交互轨迹」（替代旧 humanFidget 的直线 move）。
 */
async function fidgetHuman(page, opts = {}) {
    const moves = opts.moves || 3;
    const vp = (page.viewport && page.viewport()) || { width: 1280, height: 900 };
    for (let i = 0; i < moves; i += 1) {
        await moveMouseHuman(page, rand(80, vp.width - 80), rand(80, vp.height - 120), { minSteps: 10, maxSteps: 20 });
        await sleep(naturalDelay(200, 600));
        if (Math.random() < 0.4) await humanScroll(page, { amount: randInt(80, 260) });
    }
}

module.exports = {
    sleep, rand, randInt, cubicBezier, buildPath,
    moveMouseHuman, naturalDelay, humanScroll, fidgetHuman,
};

/**
 * Muse（Meta Muse）注册器（生产版，由 probe-muse.js 流程化而来）
 * 流程：
 *   full  = opcinbox 临时邮箱 → 6 位验证码 → 姓名生日 → 终态判定（地区闸 / 成功）→ 兑换邀请码（仅成功）→ 绑卡（注册成功才走）
 *   api   = 协议直注册（restart → send-otp → confirm-otp → frl_access_token），无浏览器、秒级；机房 IP 亦可建号
 *   probe = 仅探测页面（不消耗邮箱，验证出口 IP 是否过地区闸）
 * 用法：node scripts/muse-register.js --count=1 --mode=full|api|probe [--driver=local|roxy|adspower|bit]
 * 浏览器驱动（--driver，默认 local）：
 *   local    = 本机 Chrome/Edge（puppeteer-real-browser 直开，默认）
 *   roxy     = RoxyBrowser 指纹浏览器（API 建 profile 绑代理 → CDP 连接，跑完删）
 *   adspower = AdsPower 指纹浏览器（同上）
 *   bit      = 比特浏览器（同上）
 *   指纹浏览器 = 一号一 profile + 一号一代理 + 随机指纹，配合住宅代理可过 Meta 地区闸的浏览器侧风控
 * 邀请码：注册成功后自动走 Settings → General → Usage → Redeem invite code。
 *         想填哪个填哪个，优先级：--invite=码（控制台输入框）> config.museInviteCodes 码池轮换
 *         > config.museInviteCode 单码；都为空则跳过。每个账号用了哪个码记入 muse-accounts.json。
 *         48 小时兑换窗（从建号即开始计时），双方各得 10 亿 tokens，一号一码
 * 邮箱状态机：OTP 已提交 = 账号已创建 → 邮箱标 used（markOpcSold），绝不再回池
 *             （opcinbox 重复分配会导致第二次注册登录的是同一个老账号）
 * 地区伪装：en-US + America/New_York（BrowserService locale/timezone，见 src/browserService.js）
 * 代理轮换：一号一节点（Clash 美国节点组，见 src/proxyRotator.js）
 * 银行卡池：消耗制，一张卡默认最多 9 次（config.museCardMaxUse 可改），用完自动停用；
 *           卡信息存 payment-cards.json（gitignore），控制台「银行卡池」页导入
 * 已知限制：full 模式的浏览器终态会被 Meta 地区闸拦（muse.ai/access 等候名单）；
 *           api 模式注册接口不受地区闸影响（机房 IP 可建号拿 token），但账号使用（聊天）仍可能受限
 */
const fs = require('fs');
const path = require('path');
const { BrowserService } = require('../src/browserService');
const { MailProvider } = require('../src/mailProvider');
const { ProxyRotator } = require('../src/proxyRotator');
const { consumeCard, releaseCard } = require('../src/paymentCardPool');
const { moveMouseHuman } = require('../src/humanizer');
const { SupplyChain } = require('../src/supplyChain');
const taskStore = require('../src/tasks/taskStore');
const outbox = require('../src/outbox');
const { waitFor } = require('../src/waitFor');
// 当前任务/卡片追踪（崩溃核对用：进程挂了能知道死在哪一步、占了哪些资源）
let CURRENT_TASK = null;
let CURRENT_CARD_ID = null;
const config = require('../src/config');

const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

// ---------- 页面内可见性判定（注入页面执行） ----------
// 关键坑（2026-10-29）：不能用 offsetParent !== null 判断可见！
// position:fixed 的弹窗（Meta 的注册弹窗就是）其 offsetParent 恒为 null → 全被判成「不可见」，
// 于是代码去操作隐藏副本，改的值永远不反映到界面上（实测：日志说填了 22，界面显示 28）。
// 正确判定：排除 aria-hidden 祖先 + 矩形有实际面积 + 计算样式不是 none/hidden。
const VIS_PICK = `
    const __isVisible = (n) => {
        if (!n) return false;
        if (n.closest && n.closest('[aria-hidden="true"]')) return false;
        const r = n.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        const cs = getComputedStyle(n);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        return true;
    };
    const __pickVisible = (list) => {
        const vis = list.filter(__isVisible);
        if (vis.length) return vis[0];
        // 全都「不可见」时退而求其次：取面积最大的那个（总比命中隐藏副本强）
        let best = null; let bestArea = -1;
        for (const n of list) {
            const r = n.getBoundingClientRect();
            const area = r.width * r.height;
            if (area > bestArea) { bestArea = area; best = n; }
        }
        return best;
    };
`;
// 2026-10-28 实测硬经验：
// 真实鼠标事件（isTrusted = true）。Meta 的反滥用会在提交时看事件可信度：
// 纯 JS dispatchEvent 造出来的事件 isTrusted=false，一眼就是脚本，资料页提交必被拒。
async function trustedClick(page, el) {
    // 先滚到视野中间再量坐标；量不到 / 落在视口外就返回 false，交回合成事件兜底
    await el.evaluate((n) => n.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => {});
    await SLEEP(rand(120, 260));
    const geo = await el.evaluate((n) => {
        const r = n.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
    }).catch(() => null);
    if (!geo || geo.w < 2 || geo.h < 2) return false;
    const x = Math.round(geo.x + geo.w * (0.35 + Math.random() * 0.3));
    const y = Math.round(geo.y + geo.h * (0.35 + Math.random() * 0.3));
    if (x < 1 || y < 1 || x > geo.vw - 2 || y > geo.vh - 2) return false;
    const task = (async () => {
        await moveMouseHuman(page, x, y);
        await SLEEP(rand(60, 170));
        await page.mouse.down();
        await SLEEP(rand(55, 130));
        await page.mouse.up();
        return true;
    })();
    return Promise.race([
        task.catch(() => false),
        new Promise((resolve) => setTimeout(() => resolve(false), 8000)),
    ]);
}

// 1) 优先真实鼠标事件（可信）；2) 失败才退回页面内派发事件序列（Meta 弹窗按钮只认这一套）
// 3) 接管 AdsPower 窗口时 CDP 输入事件偶发不返回，所有分支都带超时，绝不拖死整轮
async function humanClick(page, target) {
    const found = typeof target === 'string' ? await page.$(target).catch(() => null) : target;
    if (!found) return false;
    if (await trustedClick(page, found)) return true;
    const task = (async () => {
        const el = found;
        return await el.evaluate((node) => {
            node.scrollIntoView({ block: 'center' });
            const r = node.getBoundingClientRect();
            const opts = {
                bubbles: true, cancelable: true, composed: true, view: window,
                clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0,
            };
            try { node.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (_) { /* ignore */ }
            node.dispatchEvent(new MouseEvent('mousedown', opts));
            try { node.dispatchEvent(new PointerEvent('pointerup', opts)); } catch (_) { /* ignore */ }
            node.dispatchEvent(new MouseEvent('mouseup', opts));
            node.click();
            return true;
        });
    })();
    return Promise.race([
        task.catch(() => false),
        new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
    ]);
}

// 提交前先把焦点从输入框移开：Meta 的表单要先 blur 才会跑校验/放行提交
async function blurActive(page) {
    try {
        await page.evaluate(() => {
            const el = document.activeElement;
            if (el && typeof el.blur === 'function') el.blur();
        });
        await SLEEP(rand(400, 900));
    } catch (_) { /* ignore */ }
}

/**
 * 按可见文字找按钮并用真实鼠标点它（比在页面里 .click() 更像人）
 * 返回点到的按钮文字，找不到返回 ''
 */
async function humanClickByText(page, rx) {
    let handles = [];
    try {
        handles = await page.$$('button, [role="button"]');
    } catch (_) {
        return '';
    }
    for (const h of handles) {
        const info = await h.evaluate((e) => ({
            text: (e.innerText || '').trim(),
            visible: !!e.offsetParent && !e.disabled,
        })).catch(() => null);
        if (!info || !info.visible || !info.text) continue;
        if (rx.test(info.text)) {
            if (await humanClick(page, h)) return info.text;
        }
    }
    return '';
}

/**
 * 拟人不均匀打字间隔：75% 偏快 / 22% 中速 / 3% 偶发迟疑（参考第三方注册机的 anti-bot 节奏）
 */
function humanTypeDelay() {
    const r = Math.random();
    if (r < 0.75) return rand(40, 70);
    if (r < 0.97) return rand(70, 140);
    return rand(140, 260);
}

/**
 * 真人式填框：滚动到视野 → 鼠标移入 → 三连击全选 → 逐字键入
 * selectors 可传数组，按顺序找第一个存在的；opts.kind='name' 时启用「偶发打错再删」拟人
 * 返回 { ok, value }
 */
async function humanType(page, selectors, text, opts = {}) {
    const task = (async () => {
        const list = Array.isArray(selectors) ? selectors : [selectors];
        let el = null;
        for (const sel of list) {
            // 只取可见的那个输入框：页面有隐藏副本，page.$ 会命中隐藏那份，敲进去字看不到
            const h = await page.evaluateHandle((s) => {
                const l2 = Array.from(document.querySelectorAll(s));
                const vis = l2.filter((n) => {
                    if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                    const r = n.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) return false;
                    const cs = getComputedStyle(n);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && !n.disabled;
                });
                return vis[0] || l2[0] || null;
            }, sel).catch(() => null);
            const asEl = h && h.asElement ? h.asElement() : null;
            if (asEl) { el = asEl; break; }
        }
        if (!el) return { ok: false, value: '' };
        // 先用真实鼠标点一下把焦点放进去（可信事件；elementHandle.click 在 Meta 弹窗里不可靠）
        const focused = await humanClick(page, el);
        if (!focused) await el.click({ delay: rand(40, 100) }).catch(() => {});
        await SLEEP(rand(150, 380));
        // 点歪了也可能有焦点，但绝不会在目标框里 —— 强制校验，防按键打到别处
        await el.evaluate((n) => {
            if (document.activeElement !== n) n.focus();
        }).catch(() => {});
        await page.keyboard.down('Control').catch(() => {});
        await page.keyboard.press('KeyA').catch(() => {});
        await page.keyboard.up('Control').catch(() => {});
        await SLEEP(rand(80, 200));
        await page.keyboard.press('Backspace').catch(() => {});
        // 逐字键入；name 字段偶发「打错一个字符→退格→改正」，更像真人（参考第三方 anti-bot）
        const allowTypo = opts.kind === 'name';
        let corrected = false;
        const t = String(text);
        for (let i = 0; i < t.length; i += 1) {
            const ch = t[i];
            if (allowTypo && !corrected && i < t.length - 1 && /[a-zA-Z0-9]/.test(ch) && Math.random() < 0.03) {
                const alpha = /[0-9]/.test(ch) ? '0123456789' : 'abcdefghijklmnopqrstuvwxyz';
                const wrong = alpha.replace(ch.toLowerCase(), '').charAt(Math.floor(Math.random() * (alpha.length - 1)));
                await page.keyboard.type(ch === ch.toUpperCase() ? wrong.toUpperCase() : wrong, { delay: rand(40, 90) });
                await SLEEP(rand(120, 300));
                await page.keyboard.press('Backspace');
                await SLEEP(rand(80, 200));
                corrected = true;
            }
            await page.keyboard.type(ch, { delay: humanTypeDelay() });
        }
        const value = await el.evaluate((e) => e.value).catch(() => '');
        return { ok: value === String(text), value };
    })();
    // 兜底超时：接管真实窗口时任何一步都可能卡住，绝不能把整轮拖死
    return Promise.race([
        task,
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, value: '', timeout: true }), 30000)),
    ]).catch(() => ({ ok: false, value: '' }));
}

// 页面随便动两下鼠标，制造非零的交互轨迹（带超时，CDP 输入事件可能不返回）
async function humanFidget(page) {
    const task = (async () => {
        const vp = page.viewport() || { width: 1280, height: 900 };
        for (let i = 0; i < 3; i += 1) {
            await moveMouseHuman(page, rand(120, vp.width - 120), rand(120, vp.height - 160), { minSteps: 10, maxSteps: 20 });
            await SLEEP(rand(200, 600));
        }
    })();
    await Promise.race([
        task.catch(() => {}),
        SLEEP(6000),
    ]);
}
const MUSE_URL = 'https://muse.ai/join';
// 打包版 asar 只读：结果/截图落 GPT_REGISTER_DATA_DIR（userData），开发模式仍为项目根
const DATA_DIR = process.env.GPT_REGISTER_DATA_DIR ? path.resolve(process.env.GPT_REGISTER_DATA_DIR) : path.resolve(__dirname, '..');
const RESULT_FILE = path.join(DATA_DIR, 'muse-accounts.json');
const SHOT_DIR = path.join(DATA_DIR, 'debug-screenshots');

// ---------- 参数解析 ----------
function getArg(name, def) {
    const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
    return hit ? hit.slice(`--${name}=`.length) : def;
}
const COUNT = Math.max(1, Math.min(100, parseInt(getArg('count', '1'), 10) || 1));
const MODE_RAW = getArg('mode', 'full');
const MODE = ['full', 'probe', 'api'].includes(MODE_RAW) ? MODE_RAW : 'full';
// 撞到地区闸(rate_limited/region_blocked)时，最多换 IP 重试几轮
// Muse 的准入看出口 IP，2026-10-28 用另一个住宅 IP 就成功过 → 换 IP 比放弃划算
const IP_RETRY = Math.max(0, Math.min(10, parseInt(getArg('ipRetry', '0'), 10) || 0));
// 资料页 DOM 快照（调试用）：--dumpDom=1
const DUMP_DOM = String(getArg('dumpDom', '')) === '1';
// 浏览器驱动：local=本机 Chrome 直开；roxy/adspower/bit=指纹浏览器 API；attach=接管已手动打开的指纹窗口
const DRIVER_RAW = String(getArg('driver', config.museDriver || 'local')).toLowerCase();
const DRIVER = ['local', 'roxy', 'adspower', 'bit', 'attach'].includes(DRIVER_RAW) ? DRIVER_RAW : 'local';

// 手动验证码模式：--email=you@gmail.com --otp=manual
// 用你自己的真实邮箱注册（池子邮箱域名可能被 Meta 判临时邮），验证码你在浏览器窗口里亲手输，
// 脚本只负责填邮箱、等页面跳到资料页、然后接着填姓名生日。
const PROCESS_EMAIL = String(getArg('email', '')).trim();
const MANUAL_OTP = String(getArg('otp', '')).toLowerCase() === 'manual' || config.museManualOtp === true;
// 资料页留给人点（--confirm=manual）：用来判断「拒建号」是键鼠事件被识破，还是服务端按 IP/设备限流
const MANUAL_CONFIRM = String(getArg('confirm', '')).toLowerCase() === 'manual';

// 接管模式：从「已打开的指纹浏览器」里找 CDP 端口（读 DevToolsActivePort，不用商家 API）
const ATTACH_PORT = parseInt(getArg('attachPort', config.museAttachPort || 0), 10) || 0;
let attachedProfile = null;
if (DRIVER === 'attach') {
    const { pickAttachable, listAttachable } = require('../src/attachCdp');
    const all = listAttachable();
    attachedProfile = pickAttachable(ATTACH_PORT);
    if (!attachedProfile) {
        console.error(`[Muse] 接管模式没找到可用的指纹浏览器窗口（当前检测到 ${all.length} 个）。请先在 AdsPower/比特里把环境点「打开」。`);
        process.exit(2);
    }
}

// 代理轮换器（模块级，runOne 要用；下方 IIFE 里赋值）
let rotator = null;
// 最终生效的代理（模块级；开启链式代理时指向本地 127.0.0.1:port，否则为 config 直连代理）
let effectiveProxy = null;
let chainServer = null;
let startChainForAccount = null;

// 指纹浏览器设置映射（config → 各客户端参数），driver=local 时为空
function fingerprintSettings(kind, cfg) {
    if (kind === 'roxy') {
        return {
            apiBase: cfg.roxyApiBase || 'http://127.0.0.1:50100',
            apiToken: cfg.roxyApiToken || '',
            workspaceId: cfg.roxyWorkspaceId || '',
            projectId: cfg.roxyProjectId || '',
            os: cfg.fingerprintOs || '',
        };
    }
    if (kind === 'adspower') {
        return {
            apiBase: cfg.adspowerApiBase || 'http://127.0.0.1:50325',
            apiToken: cfg.adspowerApiToken || '',
            groupId: cfg.adspowerGroupId || '0',
            os: cfg.fingerprintOs || '',
        };
    }
    if (kind === 'bit') {
        return {
            apiBase: cfg.bitApiBase || 'http://127.0.0.1:54345',
            apiToken: cfg.bitApiToken || '',
            os: cfg.fingerprintOs || '',
        };
    }
    return {};
}

// ---------- 邀请码来源（优先级从高到低） ----------
// 1) --invite=XXXXXX 命令行参数（控制台输入框/一次性指定，本批每个账号都填它）
// 2) config.museInviteCodes 码池（数组，一批账号轮换填，记录各自用了哪个）
// 3) config.museInviteCode 单码（兼容旧配置）
// 都为空 → 不兑换
const normCode = (c) => String(c || '').trim().replace(/\s+/g, '').toUpperCase();
const INVITE_ARG = normCode(getArg('invite', ''));
const INVITE_POOL = [...new Set((Array.isArray(config.museInviteCodes) ? config.museInviteCodes : [])
    .map(normCode).filter(Boolean))];
const INVITE_SINGLE = normCode(config.museInviteCode);
let inviteCursor = 0;
function nextInviteCode() {
    if (INVITE_ARG) return INVITE_ARG;
    if (INVITE_POOL.length) {
        const code = INVITE_POOL[inviteCursor % INVITE_POOL.length];
        inviteCursor += 1;
        return code;
    }
    return INVITE_SINGLE;
}
function describeInviteStrategy() {
    if (INVITE_ARG) return `指定=${INVITE_ARG}`;
    if (INVITE_POOL.length) return `码池轮换 ${INVITE_POOL.length} 个（${INVITE_POOL.join(' / ')}）`;
    return INVITE_SINGLE || '未配置（跳过兑换）';
}

const log = (...args) => console.log('[Muse]', ...args);

// ---------- API 协议直注册（restart→send-otp→confirm-otp，无浏览器秒级） ----------
// 协议来源：第三方注册机真机抓包（2026-10-02），本仓 probe-muse-api.js 实测有效（2026-10-27，机房 IP 亦可建号）
const API_BASE = 'https://muse.ai';
const API_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function apiCookieJar() {
    const jar = new Map();
    return {
        store(resp) {
            const setCookie = resp?.headers?.['set-cookie'];
            if (Array.isArray(setCookie)) {
                for (const c of setCookie) {
                    const [pair] = String(c).split(';');
                    const idx = pair.indexOf('=');
                    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
                }
            }
        },
        header() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '); },
        has: (k) => jar.has(k),
    };
}

async function runApiRegistration(index, proxy, mailProvider, base, shot) {
    const axios = require('axios');
    const { HttpsProxyAgent } = require('https-proxy-agent');
    const { randomUUID } = require('node:crypto');
    const agent = proxy?.host ? new HttpsProxyAgent(`http://${proxy.host}:${proxy.port}`) : undefined;
    const http = axios.create({ proxy: false, httpsAgent: agent, timeout: 30000 });
    const jar = apiCookieJar();
    const hatchId = randomUUID();
    const headers = (extra = {}) => ({
        'User-Agent': API_UA,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
        'Origin': API_BASE,
        'Referer': `${API_BASE}/join`,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Cookie: jar.header(),
        ...extra,
    });
    const body = (r) => (typeof r.data === 'string' ? safeJsonText(r.data) : (r.data || {}));

    // 0) 邮箱（状态机：OTP 提交即标 used）
    const created = await mailProvider.createAddress();
    const email = created?.address || created?.email || String(created || '');
    if (!email) throw new Error('邮箱创建失败');
    log(`[${index}/${COUNT}] [API] 领取邮箱: ${email}`);
    const markEmailUsed = async (note) => {
        if (mailProvider.provider === 'opcinbox' && mailProvider.markOpcSold) {
            try { await mailProvider.markOpcSold(email); }
            catch (e) { log(`[${index}/${COUNT}] [API] 邮箱标记 used 失败（不阻断）: ${e.message}`); }
        }
    };

    // 1) 预热 GET / 拿 datr
    try {
        const r = await http.get(`${API_BASE}/`, { headers: headers({ Accept: 'text/html,application/xhtml+xml,*/*', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }) });
        jar.store(r);
        log(`[${index}/${COUNT}] [API] 预热 HTTP ${r.status} datr=${jar.has('datr')}`);
    } catch (e) {
        log(`[${index}/${COUNT}] [API] 预热失败（继续）: ${e.message}`);
    }

    // 2) restart → csrf
    const rRestart = await http.post(`${API_BASE}/api/auth/native/restart`, {}, { headers: headers() });
    jar.store(rRestart);
    const restartData = body(rRestart);
    const csrf = restartData.csrf_token || '';
    if (!csrf) throw new Error(`restart 未返回 csrf_token: ${JSON.stringify(restartData).slice(0, 200)}`);
    log(`[${index}/${COUNT}] [API] csrf 就绪 (HTTP ${rRestart.status})`);

    // 3) 风控事件上报（失败不阻断）
    const hatch = {
        'X-Hatch-CSRF-Token': csrf,
        'X-Hatch-Waterfall-Id': hatchId,
        'X-Hatch-Caa-Reg-Entry-Point': 'login_home',
    };
    try { await http.post(`${API_BASE}/api/auth/caa-events`, { events: [{ type: 'page_view', path: '/join', ts: Date.now() }] }, { headers: headers(hatch) }); } catch { /* 忽略 */ }
    try { await http.post(`${API_BASE}/api/falco`, { device: randomUUID(), events: [] }, { headers: headers(hatch) }); } catch { /* 忽略 */ }

    // 4) send-otp
    const rOtp = await http.post(`${API_BASE}/api/auth/native/send-otp`, { contact_point: email, region: 'US' }, { headers: headers(hatch) });
    jar.store(rOtp);
    const otpSent = body(rOtp);
    log(`[${index}/${COUNT}] [API] send-otp HTTP ${rOtp.status} ${JSON.stringify(otpSent).slice(0, 120)}`);

    // 5) 轮询 OTP（最多 120 秒）
    let otp = '';
    for (let i = 0; i < 24; i++) {
        await SLEEP(5000);
        try {
            const mails = await mailProvider.getMailsByAddress(email, 5, 0);
            const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
            if (list.length > 0) {
                otp = list[0]?.code || (list[0]?.body || '').match(/\b(\d{6})\b/)?.[1] || '';
                if (otp) { log(`[${index}/${COUNT}] [API] 第 ${i + 1} 轮收到验证码`); break; }
            }
        } catch { /* 继续轮询 */ }
    }
    if (!otp) {
        appendResult({ ...base, email, status: 'api_no_code', finalUrl: '' });
        log(`[${index}/${COUNT}] [API] 120 秒未收到验证码，放弃`);
        return 'api_no_code';
    }

    // 6) confirm-otp → frl_access_token 或 completion_required（真实 token 字段是 auth_meta_session.frl_access_token）
    const rConfirm = await http.post(`${API_BASE}/api/auth/native/confirm-otp`, { otp_code: otp, remember_device: true }, { headers: headers(hatch) });
    jar.store(rConfirm);
    const confirmData = body(rConfirm);
    const meta = confirmData.auth_meta_session || confirmData.data?.auth_meta_session || {};
    let token = meta.frl_access_token || confirmData.access_token || confirmData.accessToken || '';
    const accountId = meta.frl_account_id || '';

    // 6b) completion_required：补姓名+生日（register-completion，CDP 抓包 2026-10-27 验证）
    //     机房 IP 此步返回 403 registrationBlocked（与浏览器 access 页同一道闸），需美国住宅 IP
    if (!token && (confirmData.registration_state === 'completion_required' || confirmData.requires_name)) {
        log(`[${index}/${COUNT}] [API] 需补资料（姓名+生日），调 register-completion`);
        // 随机身份（姓名随机 + 18-60 岁随机生日）
        const nameParts = String(require('../src/randomIdentity').generateRandomName() || 'James Wilson').trim().split(/\s+/);
        const first = nameParts[0] || 'James';
        const last = nameParts.slice(1).join(' ') || 'Wilson';
        const age = 18 + Math.floor(Math.random() * 43); // 18-60 岁
        const month = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
        const day = String(1 + Math.floor(Math.random() * 28)).padStart(2, '0');
        const dob = `${new Date().getFullYear() - age}-${month}-${day}`;
        const tosVersion = 'ntm_create_account:default_v1_meta_account_v2+docs_v1';
        try {
            const rComplete = await http.post(`${API_BASE}/api/auth/native/register-completion`, {
                date_of_birth: dob,
                first_name: first,
                last_name: last,
                tos_content_version: tosVersion,
            }, { headers: headers(hatch) });
            jar.store(rComplete);
            const completeData = body(rComplete);
            const cMeta = completeData.auth_meta_session || completeData.data?.auth_meta_session || {};
            token = cMeta.frl_access_token || completeData.access_token || completeData.accessToken || '';
            if (token) {
                log(`[${index}/${COUNT}] [API] 资料补完，注册成功！account_id=${cMeta.frl_account_id || accountId}`);
            } else {
                appendResult({ ...base, email, status: 'api_blocked', finalUrl: completeData.redirect_to || '', error: JSON.stringify(completeData).slice(0, 200), invite: null });
                log(`[${index}/${COUNT}] [API] register-completion 被拦: ${JSON.stringify(completeData).slice(0, 200)}`);
                await markEmailUsed(); // OTP 已提交，标 used 防复用
                return 'api_blocked';
            }
        } catch (e) {
            const errBody = JSON.stringify(e.response?.data || {}).slice(0, 200);
            appendResult({ ...base, email, status: 'api_blocked', finalUrl: '', error: errBody || e.message, invite: null });
            log(`[${index}/${COUNT}] [API] register-completion 异常: ${errBody || e.message}`);
            await markEmailUsed();
            return 'api_blocked';
        }
    }

    if (!token) {
        await markEmailUsed(); // OTP 已提交，账号可能已建，保险起见标 used
        appendResult({ ...base, email, status: 'api_no_token', finalUrl: confirmData.redirect_to || '', invite: null });
        log(`[${index}/${COUNT}] [API] confirm 未返回 token: ${JSON.stringify(confirmData).slice(0, 200)}`);
        return 'api_no_token';
    }
    log(`[${index}/${COUNT}] [API] 注册成功！account_id=${accountId} token=${token.slice(0, 16)}...`);

    // 7) 邮箱状态机：OTP 已提交 = 账号已创建 → 标 used，绝不再回池
    await markEmailUsed();

    // 8) 读账号自己的邀请码（8 个兼容路径，尽力而为；都失效也不阻断）
    const authHeader = { Authorization: `Bearer ${token}` };
    let ownCode = '';
    if (token) {
        const ownPaths = [
            '/api/auth/native/invite-code', '/api/auth/native/invite',
            '/api/invite/code', '/api/invite', '/api/referral/code', '/api/referral',
            '/api/user/invite-code', '/api/user/referral',
        ];
        for (const p of ownPaths) {
            try {
                const r = await http.get(`${API_BASE}${p}`, { headers: headers(authHeader) });
                if (r.status !== 200) continue;
                ownCode = extractInviteCode(body(r)) || '';
                if (ownCode) { log(`[${index}/${COUNT}] [API] 读到自己的邀请码: ${ownCode}`); break; }
            } catch { /* 试下一个 */ }
        }
        if (!ownCode) log(`[${index}/${COUNT}] [API] 未读到自己的邀请码（8 路径均无效，不影响注册结果）`);
    }

    // 9) 兑换邀请码（三级优先 + 3 个 POST 兼容路径尝试）
    const code = nextInviteCode();
    let inviteStep = { code: '', status: 'skipped' };
    if (code) {
        log(`[${index}/${COUNT}] [API] 兑换邀请码: ${code}`);
        const redeemPaths = ['/api/auth/native/redeem', '/api/invite/redeem', '/api/redeem'];
        let lastErr = '';
        for (const p of redeemPaths) {
            try {
                const r = await http.post(`${API_BASE}${p}`, { code }, { headers: headers(authHeader) });
                const d = body(r);
                if (r.status === 200 && d?.success !== false) {
                    inviteStep = { code, status: 'success', path: p };
                    log(`[${index}/${COUNT}] [API] 兑换成功 (${p})`);
                    break;
                }
                lastErr = `HTTP ${r.status} ${JSON.stringify(d).slice(0, 120)}`;
            } catch (e) { lastErr = e.message; }
        }
        if (inviteStep.status !== 'success') {
            inviteStep = { code, status: 'failed', error: lastErr };
            log(`[${index}/${COUNT}] [API] 兑换失败: ${lastErr}`);
        }
    }

    appendResult({
        ...base, email, status: 'api_success', finalUrl: confirmData.redirect_to || '',
        accessToken: token, accountId, ownInviteCode: ownCode, invite: inviteStep,
    });
    log(`[${index}/${COUNT}] [API] 完成: ${email} | 邀请码: ${inviteStep.status}`);
    return 'api_success';
}

const INVITE_KEYS = new Set(['invite_code', 'invitecode', 'referral_code', 'referralcode', 'invite_code_value', 'referral_code_value']);
function extractInviteCode(data, parentKey = '') {
    if (Array.isArray(data)) {
        for (const item of data) { const c = extractInviteCode(item, parentKey); if (c) return c; }
        return '';
    }
    if (data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data)) {
            const nk = String(k).replace(/-/g, '_').toLowerCase();
            if (typeof v === 'string') {
                const cand = v.trim();
                const isField = INVITE_KEYS.has(nk);
                const isNested = nk === 'code' && /invite|referral/i.test(parentKey);
                if ((isField || isNested) && /^[A-Za-z0-9_-]{4,64}$/.test(cand)) return cand;
            }
            const c = extractInviteCode(v, nk);
            if (c) return c;
        }
    }
    return '';
}
function safeJsonText(t) { try { return JSON.parse(t); } catch { return { _raw: String(t).slice(0, 200) }; } }

const dumpPage = async (page, tag) => {
    for (let i = 0; i < 5; i++) {
        try {
            return await page.evaluate(() => ({
                url: location.href,
                title: document.title,
                inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                    type: i.type, name: i.name, id: i.id, placeholder: i.placeholder,
                    ariaLabel: i.getAttribute('aria-label'), autocomplete: i.autocomplete,
                })),
                buttons: Array.from(document.querySelectorAll('button, [role="button"], a.btn'))
                    .filter(b => (b.innerText || '').trim().length > 0)
                    .map(b => ({ text: (b.innerText || '').trim().substring(0, 40), disabled: b.disabled }))
                    .slice(0, 12),
                text: (document.body?.innerText || '').replace(/\s+/g, ' ').substring(0, 3000),
                // 弹窗/报错条：Meta 的拒绝提示常挂在 role=dialog/alert 里，且在 body 文本末尾，
                // 老版本只取前 400 字 → 拒建号被误判成 profile_pending（2026-10-28 踩过）
                alerts: Array.from(document.querySelectorAll('[role="dialog"], [role="alert"], [role="alertdialog"]'))
                    .map(d => (d.innerText || '').replace(/\s+/g, ' ').trim())
                    .filter(Boolean).join(' | ').substring(0, 800),
            }));
        } catch (e) {
            log(`${tag} 页面跳转中，重试 ${i + 1}: ${e.message.substring(0, 60)}`);
            await SLEEP(4000);
        }
    }
    return null;
};

function classifyFinal(p) {
    const url = p?.url || '';
    const text = `${p?.text || ''} ${p?.alerts || ''}`;
    // 年龄验证漏斗（/access/verification）= 账号已建，需信用卡 $1 授权确认成年，不是地区闸
    if (/\/access\/verification/.test(url) || /confirm your age|use credit card info to help us confirm your age/i.test(text)) {
        return 'age_verification';
    }
    if (/\/access/.test(url) || /waitlist|isn.t available in your country|尚未.*开放|加入等候/i.test(text)) {
        return 'region_blocked';
    }
    // Meta 建号被拒（「can't create a new account right now」= 该设备/IP 建号被限流）
    if (/can.t create a new account|暂时无法创建|新建账户|try again later|请稍后再试/i.test(text)) {
        return 'rate_limited';
    }
    if (/aren.t able to create an account|无法创建账户|Something went wrong|出现了问题/i.test(text)) {
        return 'account_rejected';
    }
    // 还在资料页（姓名/生日表单 + 提交按钮都还在）→ 提交没生效
    if (/(finish creating your account|完成账户创建|birthday|生日)/i.test(text)
        && /(confirm|确认|by tapping)/i.test(text)) {
        return 'profile_pending';
    }
    // 弹回落地页 = 建号没成（老版本只把前 400 字拿来匹配，这里会误判 success）
    if (/log in or create an account|mobile number or email/i.test(text)) {
        return 'landing_bounced';
    }
    // 应用内部页 / 已登录特征 = 真的进去了
    if (/\/(chat|home|library|discover|create|settings|profile|onboarding|feed)/i.test(url)) return 'success';
    if (/(log out|sign out|退出登录)/i.test(text)) return 'success';
    return 'unknown';
}

// 账号记录落 SQLite（真源）+ muse-accounts.json 镜像（原子写），跨进程并发不丢记录
const { append: appendAccountRecord } = require('../src/store/museAccountStore');

function appendResult(record) {
    try {
        appendAccountRecord(record);
    } catch (e) {
        // DB 异常时退回 JSON 直写，保底不丢记录
        log(`结果落库失败，退回 JSON 直写: ${e.message}`);
        let list = [];
        try {
            if (fs.existsSync(RESULT_FILE)) list = JSON.parse(fs.readFileSync(RESULT_FILE, 'utf8'));
        } catch (_) { /* 文件损坏则重置 */ }
        if (!Array.isArray(list)) list = [];
        list.push(record);
        fs.writeFileSync(RESULT_FILE, JSON.stringify(list, null, 2), 'utf8');
    }
}

// ---------- 绑卡（注册成功后的支付/订阅步骤，消耗制卡池） ----------

/** 等待绑卡界面出现（最多 ~50 秒）；有"跳过"按钮先点掉 */
async function waitCardForm(page, index) {
    const UI_RX = /cc-number|cc-exp|cc-csc|card number|credit card|debit card|银行卡|信用卡|储蓄卡|payment method|add a card|绑定|订阅|subscribe|free trial|付款|支付/i;
    for (let i = 0; i < 12; i++) {
        const p = await dumpPage(page, `等绑卡页${i + 1}`).catch(() => null);
        const inputHit = (p?.inputs || []).some(inp =>
            UI_RX.test(`${inp.autocomplete || ''} ${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''} ${inp.ariaLabel || ''}`));
        if (inputHit || UI_RX.test(p?.text || '')) return p;
        // 试用/引导页可能有"跳过"，先跳过继续往下走
        const clicked = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"], a'))
                .filter(b => b.offsetParent !== null);
            const skip = btns.find(b => /^(跳过|skip|以后再说|maybe later|not now|先不|暂不)/i.test((b.innerText || '').trim()));
            if (skip) { skip.click(); return (skip.innerText || '').trim(); }
            return null;
        }).catch(() => null);
        if (clicked) { log(`[${index}/${COUNT}] 点击跳过: ${clicked}`); await SLEEP(5000); continue; }
        await SLEEP(4000);
    }
    return null;
}

/** 填卡：支付 iframe（Stripe 等）内字段 + 主页面账单字段 */
/** 在 page / frame 内查找匹配的可见 input 句柄 */
async function findInput(ctx, rx) {
    const handles = await ctx.$$('input:not([type="hidden"])').catch(() => []);
    for (const h of handles) {
        const ok = await h.evaluate(el => {
            if (el.offsetParent === null) return null;
            return {
                autocomplete: el.getAttribute('autocomplete') || '',
                name: el.getAttribute('name') || '',
                id: el.id || '',
                placeholder: el.getAttribute('placeholder') || '',
                aria: el.getAttribute('aria-label') || ''
            };
        }).catch(() => null);
        if (!ok) continue;
        if (rx.test(`${ok.autocomplete} ${ok.name} ${ok.id} ${ok.placeholder} ${ok.aria}`)) return h;
    }
    return null;
}

/** 真实键盘输入（让 Stripe/React 受控组件正确更新内部 state）。先清空再键入。delay 默认 25ms/字符。 */
async function typeVal(handle, val, delay = 25) {
    if (!handle) return false;
    try {
        await handle.click({ clickCount: 3 }).catch(() => {});
        await handle.press('Backspace').catch(() => {});
        await handle.type(String(val), { delay }).catch(() => {});
        // 键入后再回读一次，确认字符真进去了（Stripe 受控输入偶发丢字符）
        const after = await handle.evaluate(el => el.value || '').catch(() => '');
        if (after.replace(/\s/g, '') !== String(val).replace(/\s/g, '') && String(val).length > 0) {
            // 不一致：再补一遍（先清空再键）
            await handle.click({ clickCount: 3 }).catch(() => {});
            await handle.press('Backspace').catch(() => {});
            await handle.type(String(val), { delay }).catch(() => {});
        }
        return true;
    } catch (_) { return false; }
}

/** 填卡：支付 iframe（Stripe 等）内字段 + 主页面账单字段，全部走真实键入。
 *  关键（2026-10-29 踩坑）：Stripe 输入卡号后会重渲染 iframe，旧句柄立即失效，
 *  所以每个字段必须「现找现填」——填完卡号再重查有效期、再重查 CVV，绝不能用事先取的句柄。 */
async function fillCard(page, card) {
    // 规整：只保留数字（卡号/有效期/安全码），去掉空格与斜杠，Stripe 自行格式化
    const num = String(card.number || '').replace(/\D/g, '');
    const exp = String(card.expiry || '').replace(/\D/g, '');
    const cvc = String(card.cvv || '').replace(/\D/g, '');
    const c = { ...card, number: num, expiry: exp, cvv: cvc };
    let hit = false;
    // 逐个字段：在所有 frame（含主页面）里现找现填，避免 Stripe 重渲染使旧句柄失效
    const fillField = async (rx, val, delay) => {
        if (!val) return false;
        for (const frame of page.frames()) {
            const h = await findInput(frame, rx);
            if (h && await typeVal(h, val, delay)) return true;
        }
        return false;
    };
    if (await fillField(/cc-number|card.?number|卡号/i, c.number)) hit = true;
    if (await fillField(/cc-exp|expir|有效期/i, c.expiry)) hit = true;
    if (await fillField(/cc-csc|cvc|cvv|安全码/i, c.cvc)) hit = true;
    if (await fillField(/postal|zip|邮编/i, c.zip)) hit = true;
    if (await fillField(/cc-name|cardholder|持卡人|name on card/i, c.name)) hit = true;
    if (await fillField(/address|street|街道|地址/i, c.street)) hit = true;
    if (await fillField(/city|城市/i, c.city)) hit = true;
    if (await fillField(/state|省|州/i, c.state)) hit = true;
    return hit;
}

/** 等提交按钮可用再点（Stripe 在卡格式不全时禁用 Confirm；点 disabled 按钮=白等）。找不到/一直禁用则兜底点最后一个可见按钮。 */
async function clickEnabledSubmit(page, index) {
    for (let i = 0; i < 15; i++) {
        const info = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => b.offsetParent !== null);
            const submit = btns.find(b => /^(订阅|subscribe|start|开始|continue|继续|确认|confirm|add card|save|支付|pay|绑定)/i.test((b.innerText || '').trim()));
            if (!submit) return { found: false };
            const dis = submit.disabled || submit.getAttribute('aria-disabled') === 'true' ||
                (typeof submit.className === 'string' && /disabled/.test(submit.className));
            return { found: true, dis, txt: (submit.innerText || '').trim() };
        }).catch(() => ({ found: false }));
        if (info.found && !info.dis) {
            await page.evaluate(() => {
                const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                    .filter(b => b.offsetParent !== null);
                const submit = btns.find(b => /^(订阅|subscribe|start|开始|continue|继续|确认|confirm|add card|save|支付|pay|绑定)/i.test((b.innerText || '').trim()));
                submit?.click();
            }).catch(() => {});
            return info.txt || '(点了提交)';
        }
        await SLEEP(2000);
    }
    const fallback = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
            .filter(b => b.offsetParent !== null);
        const submit = btns.find(b => /^(订阅|subscribe|start|开始|continue|继续|确认|confirm|add card|save|支付|pay|绑定)/i.test((b.innerText || '').trim()));
        (submit || btns[btns.length - 1])?.click();
        return (submit?.innerText || '').trim() || '(点了最后一个按钮)';
    }).catch(() => null);
    return fallback;
}

/** 提交绑卡表单并判定结果：success / rejected / failed（轮询最多 ~90s） */
async function submitCardForm(page, index) {
    const clicked = await clickEnabledSubmit(page, index);
    if (clicked) log(`[${index}/${COUNT}] 绑卡提交: ${clicked}`);
    // 轮询 ~90s（参考 Python 版 120s）：卡验证结果可能延迟，且 3DS challenge 会一闪而过不判失败
    const deadline = Date.now() + 90000;
    // 失败文案（参考 Python failure_markers + 补全 Stripe/Meta 常见拒付语）：declined / payment failed / invalid card /
    // insufficient funds / security code incorrect / card expired / does not support 等，避免宽泛词误判。
    const failRx = /declined|拒绝|card was declined|payment (was )?failed|invalid card|payment method was declined|unable to authorize|could ?n'?t be authorized|verification failed|支付失败|绑卡失败|卡被拒|wrong card|expired card|insufficient funds|does not support|security code is (incorrect|invalid)|card (number|details) (is )?invalid|card (has )?expired|card error|authentication failed|3d secure|the card (number|details) (is )?(incorrect|invalid)/i;
    let last = null, reclicked = false;
    while (Date.now() < deadline) {
        await SLEEP(4000);
        const p = await dumpPage(page, '绑卡后').catch(() => null);
        const text = p?.text || '';
        const url = p?.url || '';
        last = { text, url };
        if (failRx.test(text)) {
            return { status: 'rejected', error: text.substring(0, 160), url };
        }
        if (/verified|verification complete|confirmation|thank you|all set|welcome|home|dashboard|onboarding|订阅成功|已订阅|trial started|payment complete|绑卡成功|success/i.test(url + ' ' + text)) {
            return { status: 'success', url };
        }
        // 卡表单字段全部消失（已提交/页面已跳转）→ 视为成功
        let cardFields = 0;
        try {
            for (const ctx of page.frames()) {
                const hs = await ctx.$$('input:not([type="hidden"])').catch(() => []);
                for (const h of hs) {
                    const ok = await h.evaluate(el => {
                        if (el.offsetParent === null) return false;
                        const s = `${el.getAttribute('autocomplete') || ''} ${el.getAttribute('name') || ''} ${el.getAttribute('aria-label') || ''}`;
                        return /cc-number|cc-exp|cc-csc|card.?number|cvc|cvv|expir/i.test(s);
                    }).catch(() => false);
                    if (ok) cardFields++;
                }
            }
        } catch (_) { /* ignore */ }
        if (cardFields === 0) return { status: 'success', url };
        // 仍停在验证页、卡字段还在、提交按钮仍可用 → 中途可能 Stripe 重渲染丢了点击，最后 60s 补点一次
        if (!reclicked && Date.now() > deadline - 60000) {
            await clickEnabledSubmit(page, index);
            reclicked = true;
        }
    }
    return { status: 'failed', error: `未确认绑卡结果: ${last?.url} | ${(last?.text || '').substring(0, 80)}`, url: last?.url };
}

/** 完整绑卡步骤：领卡 → 填卡 → 提交 → 归还。
 * 参考 Python 版 _handle_card_verification：卡被拒（declined 等）自动领下一张重试，递归上限 CARD_RETRY_MAX。
 * 未检测到界面/未找到字段 → 释放为 available（不消耗次数）；卡被拒 → 释放为 failed（消耗）后换下一张。 */
const CARD_RETRY_MAX = 20;
async function runCardStep(page, index, shot, retryDepth = 0) {
    if (retryDepth >= CARD_RETRY_MAX) {
        log(`[${index}/${COUNT}] 银行卡连续验证失败，已达自动换卡上限（${CARD_RETRY_MAX}）`);
        return { card: null, status: 'card_retry_exhausted' };
    }
    const card = consumeCard();
    if (!card) {
        log(`[${index}/${COUNT}] 卡池为空，跳过绑卡（请先在控制台「银行卡池」导入）`);
        return { card: null, status: 'card_pool_empty' };
    }
    CURRENT_CARD_ID = card.id;
    if (CURRENT_TASK) taskStore.step(CURRENT_TASK.taskId, 'card_claimed', { cardId: card.id });
    const last4 = String(card.number).slice(-4);
    log(`[${index}/${COUNT}] 领卡: ****${last4}（第 ${card.useCount + 1}/${card.maxUse} 次，换卡深度 ${retryDepth}）`);
    try {
        const cardPage = await waitCardForm(page, index);
        if (!cardPage) {
            releaseCard(card.id, 'available', '未检测到绑卡界面（不消耗）');
            log(`[${index}/${COUNT}] 未检测到绑卡界面，卡片已释放（不计次）`);
            return { card: last4, status: 'card_skipped' };
        }
        const filled = await fillCard(page, card);
        if (!filled) {
            releaseCard(card.id, 'available', '未找到可填写的卡字段（不消耗）');
            log(`[${index}/${COUNT}] 未找到卡字段，卡片已释放（不计次）`);
            return { card: last4, status: 'card_skipped' };
        }
        if (shot) await shot('card-filled').catch(() => {});
        const result = await submitCardForm(page, index);
        if (result.status === 'rejected') {
            // 卡被拒（declined / 无效卡等）：释放并自动领下一张重试
            releaseCard(card.id, 'failed', result.error || '卡被拒');
            log(`[${index}/${COUNT}] 卡 ****${last4} 验证失败，自动换下一张重试（深度 ${retryDepth + 1}）`);
            return await runCardStep(page, index, shot, retryDepth + 1);
        }
        releaseCard(card.id, result.status, result.error || '');
        log(`[${index}/${COUNT}] 绑卡结果: ${result.status}${result.error ? ' | ' + result.error : ''}`);
        return { card: last4, status: 'card_' + result.status };
    } catch (e) {
        releaseCard(card.id, 'available', e.message);
        log(`[${index}/${COUNT}] 绑卡异常，卡片已释放（不计次）: ${e.message}`);
        return { card: last4, status: 'card_error' };
    } finally {
        CURRENT_CARD_ID = null;
    }
}

// ---------- 邀请码兑换（注册成功后：Settings → General → Usage → Redeem invite code） ----------

/** 打开设置页并尝试定位兑换入口；返回是否看到兑换相关 UI */
async function openInviteRedeem(page) {
    // 邀请码兑换入口（前端路由表证实）：/access/invite 是专门兑换页，
    // 其余可能在 /settings 或 /settings/general 的 Usage 折叠区。逐个试，命中即返回。
    for (const route of ['https://muse.ai/access/invite', 'https://muse.ai/settings', 'https://muse.ai/settings/general']) {
        await page.goto(route, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await SLEEP(5000);
        // 先点开 "Redeem invite code" 入口（可能在 General → Usage 区，或藏在折叠面板里）
        const opened = await page.evaluate(() => {
            const rx = /redeem.*(invite|token)|invite.*code|兑换|邀请码/i;
            const els = Array.from(document.querySelectorAll('button, [role="button"], a, [role="tab"], [role="switch"]'))
                .filter(e => e.offsetParent !== null && rx.test((e.innerText || '').trim()));
            if (els.length) { els[0].click(); return (els[0].innerText || '').trim(); }
            return null;
        }).catch(() => null);
        if (opened) await SLEEP(2500);
        const hasUi = await page.evaluate(() => {
            const rx = /redeem|invite|referral|兑换|邀请/i;
            const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
            const inputHit = inputs.some(i => rx.test(`${i.placeholder || ''} ${i.getAttribute('aria-label') || ''} ${i.name || ''} ${i.id || ''}`));
            const textHit = rx.test((document.body?.innerText || '').slice(0, 4000));
            return inputHit || textHit;
        }).catch(() => false);
        if (hasUi) return route;
    }
    return null;
}

/** 兑换邀请码：code 由调用方给出（--invite 参数 / 码池轮换 / 单码）；为空则整体跳过 */
async function redeemInvite(page, index, shot, code) {
    if (!code) {
        log(`[${index}/${COUNT}] 本次未指定邀请码，跳过兑换`);
        return { code: '', status: 'skipped' };
    }
    log(`[${index}/${COUNT}] 开始兑换邀请码: ${code}`);
    try {
        const route = await openInviteRedeem(page);
        if (!route) {
            await shot('invite-entry-not-found').catch(() => {});
            log(`[${index}/${COUNT}] 设置页未找到兑换入口`);
            return { code, status: 'entry_not_found' };
        }
        // 填入邀请码输入框（只认邀请/兑换语境的输入框，找不到就明说，不瞎填）
        const filled = await page.evaluate((c) => {
            const rx = /invite|referral|redeem|兑换|邀请/i;
            const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])')).filter(i => i.offsetParent !== null);
            const input = inputs.find(i => rx.test(`${i.placeholder || ''} ${i.getAttribute('aria-label') || ''} ${i.name || ''} ${i.id || ''}`));
            if (!input) return null;
            input.scrollIntoView({ block: 'center' });
            input.focus();
            input.click();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, c);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return input.value;
        }, code).catch(() => null);
        if (filled !== code) {
            await shot('invite-input-not-found').catch(() => {});
            log(`[${index}/${COUNT}] 未找到邀请码输入框（filled=${filled}）`);
            return { code, status: 'input_not_found' };
        }
        await SLEEP(800);
        await shot('invite-filled');
        // 提交
        await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter(b => b.offsetParent !== null && (b.innerText || '').trim().length > 0);
            const submit = btns.find(b => /redeem|confirm|兑换|确认|submit|apply/i.test((b.innerText || '').trim()));
            (submit || btns[btns.length - 1])?.click();
        }).catch(() => {});
        await SLEEP(6000);
        const p = await dumpPage(page, '兑换后').catch(() => null);
        const text = p?.text || '';
        if (/invalid|expired|already (used|redeemed)|used up|limit reached|错误|失败|无效|已用完|已达上限|不符合/i.test(text)) {
            await shot('invite-failed').catch(() => {});
            log(`[${index}/${COUNT}] 兑换失败: ${text.substring(0, 100)}`);
            return { code, status: 'failed', error: text.substring(0, 120) };
        }
        if (/success|succeed|redeemed|已兑换|兑换成功|additional tokens|tokens.*added|到账/i.test(text)) {
            await shot('invite-success').catch(() => {});
            log(`[${index}/${COUNT}] 兑换成功: ${code}`);
            return { code, status: 'success' };
        }
        await shot('invite-unconfirmed').catch(() => {});
        log(`[${index}/${COUNT}] 兑换结果未确认: ${text.substring(0, 100)}`);
        return { code, status: 'unconfirmed', error: text.substring(0, 120) };
    } catch (e) {
        log(`[${index}/${COUNT}] 兑换异常: ${e.message}`);
        return { code, status: 'error', error: e.message };
    }
}

async function runOne(index) {
    // 接管模式：浏览器自带代理，邮箱接口走本机直连（opcinbox 国内可直连）
    // 其它模式：优先用 IIFE 里算好的 effectiveProxy（链式代理时指向本地入口），否则按 config 直连
    const proxy = DRIVER === 'attach' ? null : (effectiveProxy !== null ? effectiveProxy : (config.proxyHost ? {
        host: config.proxyHost, port: config.proxyPort,
        username: config.proxyUsername, password: config.proxyPassword,
    } : null));

    // 一号一 IP：每个账号换一个新的粘性会话（同端口、不同 sid → 不同出口）
    if (DRIVER !== 'attach' && startChainForAccount) {
        try { startChainForAccount(`muse${index}`); } catch (e) { log(`[${index}/${COUNT}] 换 IP 失败，沿用上一个: ${e.message}`); }
        await SLEEP(1500);
    }

    // 邮件后端（opcinbox）走 Clash 本地直连（7897，不经 CliProxy 隧道）——
    // 沙箱直连出网到 opcinbox 间歇 ECONNABORTED 不稳；走 CliProxy 隧道又 ECONNRESET；
    // 唯独经 Clash 直连主机出口稳定（实测 8/8 OK）。浏览器仍走美国住宅链（8899→CliProxy）。
    const mailProxy = config.mailProvider === 'opcinbox'
        ? { host: config.proxyUpstreamHost, port: config.proxyUpstreamPort }
        : proxy;
    const mailProvider = new MailProvider({
        baseUrl: config.mailBaseUrl,
        adminPassword: config.mailAdminPassword,
        sitePassword: config.mailSitePassword,
        domain: '',
        provider: config.mailProvider,
        adminEmail: config.mailAdminEmail,
        adminToken: config.mailAdminToken,
        userType: config.mailUserType,
        proxy: mailProxy,
    });
    // 统一资源供应链（信任评分 + 统一领用/释放）：full 模式邮箱改走 supply.acquireEmail，
    // 信任评分即时生效；API 模式仍用上面的 mailProvider（协议直注册收码）。
    const supply = new SupplyChain(config);
    let emailHandle = null;

    // API 直注册：不走浏览器，restart→send-otp→confirm-otp 秒级建号
    if (MODE === 'api') {
        const base = { index, mode: MODE, at: new Date().toISOString() };
        try {
            return await runApiRegistration(index, proxy, mailProvider, base, () => Promise.resolve());
        } catch (e) {
            appendResult({ ...base, email: '', status: 'api_error', finalUrl: '', error: e.message });
            log(`[${index}/${COUNT}] [API] 异常: ${e.message}`);
            return 'api_error';
        }
    }

    // 每账号独立 profile，避免上一个账号的 Meta 会话串号
    // locale/timezone 留空 = BrowserService 按 GeoIP 自动匹配（出口 IP 实际地理，参考包 geoip 机制）
    const browserOptions = {
        useChrome: config.useChrome,
        chromePath: config.chromePath,
        incognito: true,
    };
    if (DRIVER === 'attach') {
        // 接管已打开的指纹窗口：不建 profile、不改指纹、跑完只断开不关窗
        browserOptions.attachPort = attachedProfile.port;
        log(`[${index}/${COUNT}] 浏览器驱动: 接管指纹窗口 CDP 127.0.0.1:${attachedProfile.port}（${attachedProfile.name}｜lang=${attachedProfile.lang || '?'}）`);
    } else if (DRIVER !== 'local') {
        // 指纹浏览器：profile 由驱动 API 创建（自带 profile 目录），不需要本机 userDataDir
        browserOptions.fingerprint = {
            kind: DRIVER,
            settings: fingerprintSettings(DRIVER, config),
            deleteAfterRun: DRIVER === 'roxy' ? config.roxyDeleteAfterRun !== false
                : DRIVER === 'adspower' ? config.adspowerDeleteAfterRun !== false
                    : config.bitDeleteAfterRun !== false,
        };
        log(`[${index}/${COUNT}] 浏览器驱动: 指纹浏览器(${DRIVER})，一号一 profile 绑当前代理`);
    } else {
        browserOptions.userDataDir = `browser-profile-muse-${index}`;
    }
    const browserService = new BrowserService(proxy, browserOptions);

    // 截图加 15s 上限：接管真实指纹窗口时，页面有下拉浮层/忙渲染会让 captureScreenshot 卡死整轮
    const shot = (name) => Promise.race([
        browserService.screenshot(`muse-reg-${index}-${name}.png`),
        new Promise((resolve) => setTimeout(resolve, 15000)),
    ]).catch(() => {});
    const base = { index, mode: MODE, at: new Date().toISOString() };
    // 持久化任务状态机：先落库再走流程，每步边界推进（崩溃后可核对占用的邮箱/卡）
    CURRENT_TASK = taskStore.createTask('muse_register', index);
    base.taskId = CURRENT_TASK.taskId;

    // 一号一节点：启动前先把出口切到下一个美国节点（失败则沿用当前节点，不中断）
    let node = null;
    if (rotator) {
        const r = await rotator.rotate();
        node = r.ok ? r.node : null;
        log(`[${index}/${COUNT}] 出口节点: ${r.ok ? r.node : '切换失败(' + r.status + ')，沿用当前节点'}`);
        if (r.ok) await SLEEP(3000); // 等节点切换生效再开浏览器
    }
    base.node = node; // 记录该账号使用的出口节点（null = 未轮换/切换失败）

    await browserService.launch();
    try {
        log(`[${index}/${COUNT}] 打开 ${MUSE_URL}（代理 ${proxy ? proxy.host + ':' + proxy.port : '无'}）`);
        await browserService.page.goto(MUSE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await SLEEP(8000);
        const p1 = await dumpPage(browserService.page, '注册页');
        log(`[${index}/${COUNT}] 落地页: ${p1?.url} | ${p1?.title}`);

        if (MODE === 'probe') {
            await shot('probe-landing');
            const blocked = /access|waitlist/i.test(p1?.url || '');
            appendResult({ ...base, status: blocked ? 'region_blocked' : 'reachable', finalUrl: p1?.url });
            log(`[${index}/${COUNT}] 探测结果: ${blocked ? '地区闸生效（未开放）' : '页面可达'}`);
            return blocked ? 'region_blocked' : 'reachable';
        }

        // ===== 完整注册 =====
        // /join 有时只是「Open on iOS / Open on Android / Open on web」分流页，
        // 不点进网页版就没有登录框（本机 Chrome 首次访问就是这情况）
        const ensureLoginForm = async () => {
            const hasInput = async () => !!(await browserService.page.$(
                'input[placeholder="Mobile number or email"], input[aria-label="Mobile number or email"], input[autocomplete*="username"], input[type="email"]'
            ).catch(() => null));
            for (let i = 0; i < 4; i += 1) {
                if (await hasInput()) return true;
                let hit = await humanClickByText(browserService.page, /^(open on web|use web|continue on web|open web)$/i);
                if (!hit) {
                    hit = await browserService.page.evaluate(() => {
                        const btns = Array.from(document.querySelectorAll('button, [role="button"], a'))
                            .filter(b => b.offsetParent !== null && (b.innerText || '').trim());
                        const t = btns.find(b => /open on web|use web|continue on web|get started|sign ?up|log ?in/i.test((b.innerText || '').trim()));
                        if (!t) return '';
                        t.click();
                        return (t.innerText || '').trim();
                    }).catch(() => '');
                }
                if (hit) log(`[${index}/${COUNT}] 分流页点「${hit}」进入网页版`);
                await SLEEP(rand(2500, 4000));
            }
            return hasInput();
        };
        if (!(await ensureLoginForm())) log(`[${index}/${COUNT}] 没找到登录框（页面可能改版）`);

        let email;
        if (MANUAL_OTP && PROCESS_EMAIL) {
            email = PROCESS_EMAIL;
            log(`[${index}/${COUNT}] 手动模式，使用指定邮箱: ${email}`);
        } else {
            // 统一供应链领邮箱：可信多源调度（outlook/imap/cloudflare_domain，EMAIL_SOURCE 顺序兜底），
            // 全部失败退回旧直连（opcinbox/cloud-mail）
            emailHandle = await supply.acquireEmail(config.emailSource, { proxy: mailProxy }).catch(() => null);
            if (!emailHandle) {
                await mailProvider.createAddress();
                email = mailProvider.getEmail();
            } else {
                email = emailHandle.email;
            }
            log(`[${index}/${COUNT}] 分配邮箱: ${email}${emailHandle ? `（trust=${emailHandle.trust}）` : '（直连退回）'}`);
        }
        if (CURRENT_TASK) taskStore.step(CURRENT_TASK.taskId, 'email_claimed', { email, emailSource: emailHandle ? (emailHandle.source || emailHandle.provider) : config.mailProvider });

        // 拟人键入邮箱：先甩两下鼠标，再逐字敲（真实键盘事件，替代原来的 JS 赋值）
        await humanFidget(browserService.page);
        let typed = await humanType(browserService.page, [
            'input[placeholder="Mobile number or email"]',
            'input[aria-label="Mobile number or email"]',
            'input[autocomplete*="username"]',
            'input[type="text"]',
        ], email);
        if (!typed.ok) {
            // 兜底：老办法 JS 赋值
            const fallback = await browserService.page.evaluate((mail) => {
                const input = document.querySelector(
                    'input[placeholder="Mobile number or email"], input[aria-label="Mobile number or email"], input[autocomplete*="username"]'
                ) || Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(i => i.offsetParent !== null);
                if (!input) return false;
                input.scrollIntoView({ block: 'center' });
                input.focus();
                input.click();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, mail);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return input.value;
            }, email);
            typed = { ok: fallback === email, value: fallback };
        }
        log(`[${index}/${COUNT}] 填入邮箱: ${typed.ok ? 'OK' : '异常 -> ' + typed.value}`);
        await blurActive(browserService.page);
        await SLEEP(rand(600, 1200));
        await shot('filled');

        const clickedContinue = await humanClickByText(browserService.page, /继续|continue|sign\s?up|register|创建|next/i);
        if (!clickedContinue) {
            await browserService.page.evaluate(() => {
                const cands = Array.from(document.querySelectorAll('button, [role="button"]'))
                    .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                const byText = cands.find(b => /继续|continue|sign\s?up|register|创建|next/i.test(b.innerText || ''));
                (byText || cands[cands.length - 1])?.click();
            });
        }
        // 条件等待替代固定 sleep：邮箱提交后等页面跳到验证码页/资料页（满足即走，最多 25s，保底 2s 停留）
        await waitFor(browserService.page, (p) => p.evaluate(() => {
            const t = document.body ? document.body.innerText : '';
            const hasOtpInput = !!document.querySelector('input[aria-label="6-digit security code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]');
            return hasOtpInput || /完成账户创建|生日|birthday|create your account|finish creating|enter the code|verification code|确认码|验证码/i.test(t);
        }), { timeout: 25000, desc: '验证码页/资料页出现' });
        await SLEEP(2000);

        if (MANUAL_OTP) {
            // 手动模式：码在你自己信箱里，你在浏览器窗口里输入；脚本只等页面跳走
            log(`[${index}/${COUNT}] 手动模式：请在浏览器窗口里查看 ${email} 的验证码并输入，然后点继续（最多等 6 分钟）`);
            const deadline = Date.now() + 6 * 60 * 1000;
            let advanced = false;
            while (Date.now() < deadline) {
                await SLEEP(5000);
                const p = await dumpPage(browserService.page, '等手动验证码');
                const text = p?.text || '';
                if (/完成账户创建|生日|birthday|create your account|finish creating/i.test(text)) {
                    advanced = true;
                    log(`[${index}/${COUNT}] 手动验证码已通过，页面已进入资料页`);
                    break;
                }
            }
            if (!advanced) {
                appendResult({ ...base, email, status: 'no_code', finalUrl: '' });
                log(`[${index}/${COUNT}] 等待手动验证码超时（6 分钟），放弃该账号`);
                return 'no_code';
            }
            await shot('code-filled');
        } else {
        // 取验证码：可信邮箱走 settle 机制 waitForOtp（参考包同款：抓到首封再等 settle 秒防旧码）；
        // 遗留直连（opcinbox/cloud-mail）退回旧轮询
        let code = null;
        if (emailHandle && typeof emailHandle.waitForOtp === 'function') {
            const emailSubmitTs = Date.now() / 1000 - 20;
            try {
                code = await emailHandle.waitForOtp(emailSubmitTs, {
                    max_wait: config.otpMaxWait,
                    poll_interval: config.otpPollInterval,
                    settle_seconds: config.otpSettleSeconds,
                });
            } catch (e) {
                log(`[${index}/${COUNT}] 取码失败: ${e.message.substring(0, 100)}`);
            }
        } else {
            let found = null;
            for (let i = 0; i < 20; i++) {
                await SLEEP(5000);
                try {
                    const mails = emailHandle ? await emailHandle.checkInbox(5, 0) : await mailProvider.getMailsByAddress(email, 5, 0);
                    const list = Array.isArray(mails) ? mails : (mails?.mails || mails?.data || []);
                    if (list.length > 0) { found = list; log(`[${index}/${COUNT}] 第 ${i + 1} 轮收到邮件`); break; }
                } catch (e) {
                    log(`[${index}/${COUNT}] 收信第 ${i + 1} 轮异常: ${e.message.substring(0, 80)}`);
                }
            }
            code = found ? (found[0]?.code || (found[0]?.body || '').match(/\b(\d{6})\b/)?.[1]) : null;
        }
        if (!code) {
            appendResult({ ...base, email, status: 'no_code', finalUrl: '' });
            log(`[${index}/${COUNT}] 未收到验证码，放弃该账号`);
            // 没收到验证码：账号未建成，可信邮箱退回池子可复用；遗留直连标记售出防死循环
            if (emailHandle) {
                try { await emailHandle.release('available'); log(`[${index}/${COUNT}] 邮箱已释放回池（OTP 无回应）`); }
                catch (e) { log(`[${index}/${COUNT}] 释放失败（不阻断）: ${e.message.substring(0, 80)}`); }
            }
            return 'no_code';
        }
        log(`[${index}/${COUNT}] 验证码: ${code}`);
        // 拟人键入验证码
        let typedCode = await humanType(browserService.page, [
            'input[aria-label="6-digit security code"]',
            'input[autocomplete="one-time-code"]',
            'input[inputmode="numeric"]',
            'input[type="text"]',
        ], code);
        if (!typedCode.ok) {
            const fallbackCode = await browserService.page.evaluate((c) => {
                const input = document.querySelector(
                    'input[aria-label="6-digit security code"], input[autocomplete="one-time-code"]'
                ) || Array.from(document.querySelectorAll('input:not([type="hidden"],[type="checkbox"])')).find(i => i.offsetParent !== null);
                if (!input) return false;
                input.focus();
                input.click();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, c);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return input.value;
            }, code);
            typedCode = { ok: fallbackCode === code, value: fallbackCode };
        }
        log(`[${index}/${COUNT}] 验证码填入: ${typedCode.ok ? 'OK' : '异常 -> ' + typedCode.value}`);
        await SLEEP(rand(800, 1600));
        await shot('code-filled');
        }
        if (CURRENT_TASK) taskStore.step(CURRENT_TASK.taskId, 'otp_submitted', { email });

        // 邮箱状态机：OTP 已提交 = 账号已创建 → 标 used，绝不再回池（opcinbox 重复分配会登录到同一个老账号）
        if (!MANUAL_OTP && emailHandle) {
            try {
                await emailHandle.release();
                log(`[${index}/${COUNT}] 邮箱已标记 used: ${email}`);
            } catch (e) {
                log(`[${index}/${COUNT}] 邮箱标记 used 失败（不阻断）: ${e.message.substring(0, 80)}`);
            }
        }

        // Meta 填完验证码常常自动跳到生日页；若这里再盲目点一次「确认」，
        // 点中的就是生日页的提交按钮（姓名/生日还是空的）→ Meta 直接拒建号
        // "You aren't able to create an account based on the information you provided"。
        // 所以先等页面自己跳，确认还在验证码页才点。
        // 条件等待替代固定 sleep：等验证码后页面跳转（进资料页即走，最多 12s）
        await waitFor(browserService.page, (p) => p.evaluate(() => {
            const t = document.body ? document.body.innerText : '';
            return /完成账户创建|生日|birthday|create your account|finish/i.test(t);
        }), { timeout: 12000, desc: '验证码后进资料页' });
        const pAfterCode = await dumpPage(browserService.page, '验证码后');
        try {
            const __bs = await browserService.page.evaluate(() => Array.from(document.querySelectorAll('button, [role="button"]'))
                .map(b => ({ t: (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 30), dis: b.disabled, vis: !!b.offsetParent }))
                .filter(b => b.t));
            log(`[${index}/${COUNT}] [诊断] 验证码后按钮=${JSON.stringify(__bs)} inputs=${(pAfterCode?.inputs || []).map(i => i.autocomplete || i.placeholder || '').join(',')}`);
        } catch (_) {}
        const alreadyOnProfile = /完成账户创建|生日|birthday|create your account|finish/i.test(pAfterCode?.text || '')
            || (pAfterCode?.inputs || []).some(i => /given-name|family-name/.test(i.autocomplete || ''))
            || (pAfterCode?.inputs || []).some(i => /birthday|生日/i.test(`${i.placeholder || ''} ${i.ariaLabel || ''}`));
        if (alreadyOnProfile) {
            log(`[${index}/${COUNT}] 验证码后已自动进入资料页，跳过确认点击（避免空表单提交被拒）`);
        } else {
            const hit = await humanClickByText(browserService.page, /确认|confirm|continue|继续/i);
            if (!hit) {
                await browserService.page.evaluate(() => {
                    const btns = Array.from(document.querySelectorAll('button, [role="button"]'))
                        .filter(b => (b.innerText || '').trim().length > 0 && b.offsetParent !== null);
                    const confirm = btns.find(b => /确认|confirm|continue|继续/i.test(b.innerText || ''));
                    (confirm || btns[btns.length - 1])?.click();
                });
            }
            await SLEEP(10000);
        }
        const p3 = await dumpPage(browserService.page, '确认后');
        log(`[${index}/${COUNT}] 确认后: ${p3?.url}`);

        // ===== 姓名 + 生日 =====
        const isProfileStep = /完成账户创建|生日|birthday|create your account|finish/i.test(p3?.text || '')
            || (p3?.inputs || []).some(i => /given-name|family-name/.test(i.autocomplete || ''));
        if (!isProfileStep) {
            const status = classifyFinal(p3);
            appendResult({ ...base, email, status, finalUrl: p3?.url });
            log(`[${index}/${COUNT}] 未进入资料页，终态判定: ${status}（${p3?.text?.substring(0, 80)}）`);
            return status;
        }

        const { generateRandomName, generateBirthday } = require('../src/randomIdentity');
        const [first, last] = generateRandomName().split(' ');
        const bday = generateBirthday();
        log(`[${index}/${COUNT}] 随机身份: ${first} ${last}｜生日 ${bday.year}-${bday.month}-${bday.day}`);

        // 调试：把资料页真实 DOM 快照落盘（姓名输入框到底有几个、在哪、可见性指标）
        if (DUMP_DOM) {
            const dom = await browserService.page.evaluate(() => {
                const rect = (n) => {
                    const r = n.getBoundingClientRect();
                    const cs = getComputedStyle(n);
                    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), display: cs.display, visibility: cs.visibility, opacity: cs.opacity, position: cs.position };
                };
                return {
                    url: location.href,
                    text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
                    inputs: Array.from(document.querySelectorAll('input')).map((i) => ({
                        type: i.type, ac: i.getAttribute('autocomplete') || '',
                        ph: i.placeholder || '', al: i.getAttribute('aria-label') || '',
                        name: i.name || '', id: i.id || '', value: i.value,
                        ariaHidden: !!i.closest('[aria-hidden="true"]'),
                        offsetParentNull: i.offsetParent === null,
                        rect: rect(i),
                    })),
                    comboboxes: Array.from(document.querySelectorAll('[role="combobox"]')).map((c) => ({
                        al: c.getAttribute('aria-label') || '', text: (c.innerText || '').trim(),
                        ariaHidden: !!c.closest('[aria-hidden="true"]'), offsetParentNull: c.offsetParent === null, rect: rect(c),
                    })),
                    selects: Array.from(document.querySelectorAll('select')).map((s) => ({
                        ac: s.getAttribute('aria-label') || '', selected: (s.options[s.selectedIndex] || {}).text || '',
                        optCount: s.options.length, ariaHidden: !!s.closest('[aria-hidden="true"]'), rect: rect(s),
                    })),
                };
            }).catch(() => null);
            if (dom) {
                const f = path.join(DATA_DIR, `muse-dom-${index}-${Date.now()}.json`);
                fs.writeFileSync(f, JSON.stringify(dom, null, 1), 'utf8');
                log(`[${index}/${COUNT}] 资料页 DOM 快照 → ${f}`);
                log(`[${index}/${COUNT}] input 数量=${dom.inputs.length}：${JSON.stringify(dom.inputs.map((i) => ({ ac: i.ac, ph: i.ph, v: i.value, ah: i.ariaHidden, opNull: i.offsetParentNull, w: i.rect.w, h: i.rect.h })))}`);
            }
        }
        // ===== 阶段 1：姓名页 =====
        // 关键（2026-10-29 DOM 快照实测）：Meta 注册是**两页**！
        //   姓名页：有 input[autocomplete=given-name/family-name]，0 个 combobox
        //   生日页：0 个 input，有 3 个 combobox(Month/Day/Year) + 3 个隐藏 select
        // 之前当成一页处理 → 走到生日页时还在找 input，必然找不到 → 时灵时不灵。
        // 所以每阶段先检测本页控件是否存在，不存在就跳过（不算失败）。
        const hasNameInputs = await browserService.page.evaluate(() => {
            const vis = (n) => {
                if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                const r = n.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return false;
                const cs = getComputedStyle(n);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
            };
            const sel = 'input[autocomplete="given-name"], input[autocomplete="family-name"]';
            return Array.from(document.querySelectorAll(sel)).filter(vis).length;
        }).catch(() => 0);
        const hasBirthdayBoxes = await browserService.page.evaluate(() => {
            const vis = (n) => {
                if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                const r = n.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return false;
                const cs = getComputedStyle(n);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
            };
            return Array.from(document.querySelectorAll('[role="combobox"][aria-label="Month"], [role="combobox"][aria-label="Day"], [role="combobox"][aria-label="Year"]')).filter(vis).length;
        }).catch(() => 0);
        log(`[${index}/${COUNT}] 当前页: 可见姓名输入框=${hasNameInputs} 可见生日下拉=${hasBirthdayBoxes}`);

        // 拟人填名（两个输入框分别逐字敲）；本页没有姓名框就跳过
        let typedFirst = { ok: false, value: '' };
        let typedLast = { ok: false, value: '' };
        if (hasNameInputs > 0) {
            typedFirst = await humanType(browserService.page, [
                'input[autocomplete="given-name"]', 'input[placeholder="名"]', 'input[placeholder*="First"]',
            ], first, { kind: 'name' });
            await SLEEP(rand(300, 700));
            typedLast = await humanType(browserService.page, [
                'input[autocomplete="family-name"]', 'input[placeholder="姓"]', 'input[placeholder*="Last"]',
            ], last, { kind: 'name' });
        }
        if (hasNameInputs > 0 && (!typedFirst.ok || !typedLast.ok)) {
            // 兜底也只动可见输入框
            await browserService.page.evaluate(([f, l]) => {
                const __isVis = (n) => {
                    if (!n) return false;
                    if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                    const r = n.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) return false;
                    const cs = getComputedStyle(n);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
                };
                const fill = (sel, val) => {
                    const list = Array.from(document.querySelectorAll(sel));
                    const vis = list.filter(__isVis);
                    const el = vis[0] || list[0];
                    if (!el) return false;
                    el.focus();
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    setter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    return el.value;
                };
                return [
                    fill('input[autocomplete="given-name"], input[placeholder="名"], input[placeholder*="First"]', f),
                    fill('input[autocomplete="family-name"], input[placeholder="姓"], input[placeholder*="Last"]', l),
                ];
            }, [first, last]);
            log(`[${index}/${COUNT}] 姓名键入兜底: ${typedFirst.ok ? first : '先名失败'} / ${typedLast.ok ? last : '后姓失败'}`);
        }
        // 校验姓名是否真的落在可见输入框里（隐藏副本不算）
        const readNames = async () => browserService.page.evaluate(() => {
                const __isVis = (n) => {
                    if (!n) return false;
                    if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                    const r = n.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) return false;
                    const cs = getComputedStyle(n);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
                };
            const get = (sels) => {
                for (const s of sels) {
                    const list = Array.from(document.querySelectorAll(s));
                    const vis = list.filter(__isVis);
                    const el = vis[0] || list[0];
                    if (el) return (el.value || '').trim();
                }
                return '';
            };
            return {
                first: get(['input[autocomplete="given-name"]', 'input[placeholder="名"]', 'input[placeholder*="First"]']),
                last: get(['input[autocomplete="family-name"]', 'input[placeholder="姓"]', 'input[placeholder*="Last"]']),
            };
        }).catch(() => ({}));
        let nameVals = await readNames();
        if (hasNameInputs > 0) log(`[${index}/${COUNT}] 姓名可见值: ${nameVals.first || '空'} / ${nameVals.last || '空'}`);
        // 兜底：React 受控 input 用普通 JS setter 会丢值（value tracker 拦截，state 不更新），
        // 必须「聚焦 + 原型 setter + input/change 事件」，填完还要回读验证
        if (!nameVals.first || !nameVals.last) {
            const fixed = await browserService.page.evaluate(([f, l]) => {
                const __isVis = (n) => {
                    if (!n) return false;
                    if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                    const r = n.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) return false;
                    const cs = getComputedStyle(n);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
                };
                const fill = (sel, val) => {
                    const list = Array.from(document.querySelectorAll(sel));
                    const vis = list.filter(__isVis);
                    const el = vis[0] || list[0];
                    if (!el) return false;
                    el.focus();
                    el.click();
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    setter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    el.blur();
                    return el.value === val;
                };
                return {
                    first: fill('input[autocomplete="given-name"], input[placeholder="名"], input[placeholder*="First"]', f),
                    last: fill('input[autocomplete="family-name"], input[placeholder="姓"], input[placeholder*="Last"]', l),
                };
            }, [first, last]).catch(() => ({}));
            log(`[${index}/${COUNT}] 姓名 React 兜底: 先名=${fixed.first ? 'OK' : '失败'} 后姓=${fixed.last ? 'OK' : '失败'}`);
            await SLEEP(rand(400, 800));
            nameVals = await readNames();
            log(`[${index}/${COUNT}] 姓名可见值(兜底后): ${nameVals.first || '空'} / ${nameVals.last || '空'}`);
        }
        if (hasNameInputs > 0 && (!nameVals.first || !nameVals.last)) {
            appendResult({ ...base, email, status: 'name_incomplete', finalUrl: p3?.url });
            log(`[${index}/${COUNT}] 终态: name_incomplete（姓名没落进可见输入框，主动放弃提交）`);
            return 'name_incomplete';
        }
        // 姓名页填完 → 点「继续/确认」进入生日页
        if (hasNameInputs > 0) {
            const nextHit = await humanClickByText(browserService.page, /^(继续|下一步|确认|Continue|Next|Confirm|下一步)$/i);
            log(`[${index}/${COUNT}] 姓名页提交: ${nextHit || '未找到按钮'}`);
            await SLEEP(rand(6000, 9000));
        }
        await SLEEP(rand(600, 1100));

        // 找可见且文字匹配的元素句柄（真实鼠标点，替代页面内 .click()）
        const clickMatchByText = async (selectors, rx) => {
            for (const sel of selectors) {
                let handles = [];
                try { handles = await browserService.page.$$(sel); } catch (_) { continue; }
                for (const h of handles) {
                    const info = await h.evaluate((e) => ({
                        text: (e.innerText || '').trim(),
                        visible: !!e.offsetParent,
                    })).catch(() => null);
                    if (!info || !info.visible || !info.text) continue;
                    if (rx.test(info.text)) {
                        if (await humanClick(browserService.page, h)) return info.text;
                    }
                }
            }
            return '';
        };

        // ===== 生日三个下拉 =====
        // 两个坑（2026-10-28 踩过）：
        //  a) 年月/日期列表是虚拟滚动，目标项不在视口里时 DOM 里根本没有它 → 必须先滚屏找
        //  b) 点不到就在页面里乱点会点到左上角返回箭头 → 直接弹回落地页，白丢一个邮箱
        // 所以：填完必须回读校验，没填进去就不许点提交
        const triggerTexts = async () => browserService.page.evaluate(() => Array.from(
            document.querySelectorAll('button, [role="button"], [role="combobox"]')
        ).filter(b => b.offsetParent !== null).map(b => (b.innerText || '').trim())).catch(() => []);

        const findTrigger = async (rx) => {
            const handles = await browserService.page.$$('button, [role="button"], [role="combobox"]').catch(() => []);
            for (const h of handles) {
                const info = await h.evaluate((e) => ({
                    text: (e.innerText || '').trim(),
                    visible: !!e.offsetParent,
                })).catch(() => null);
                if (info && info.visible && info.text && rx.test(info.text)) return { handle: h, text: info.text };
            }
            return null;
        };

        // 滚一屏下拉列表再找（虚拟滚动列表只渲染视口内的项）
        const scrollListbox = async (dir) => browserService.page.evaluate((d) => {
            const inPopup = (n) => !!(n.closest && n.closest('[role="listbox"], [role="menu"], [role="dialog"]'));
            const scrollable = Array.from(document.querySelectorAll('*')).filter(n =>
                n.offsetParent !== null
                && n.scrollHeight > n.clientHeight + 16
                && (inPopup(n) || n.querySelector('[role="option"]')));
            if (!scrollable.length) return false;
            // 取最内层（可滚动区域最小的那个），避免把整页滚了
            scrollable.sort((a, b) => (a.scrollHeight - a.clientHeight) - (b.scrollHeight - b.clientHeight));
            const box = scrollable[0];
            const before = box.scrollTop;
            box.scrollTop = before + d * Math.max(140, Math.floor(box.clientHeight * 0.85));
            return box.scrollTop !== before;
        }, dir).catch(() => false);

        // 生日三项：页面是「隐藏原生 select（表单真值）+ 可见 combobox 按钮（UI）」双轨，
        // 四个坑（2026-10-28/29 实测）：
        //   a) select() 改值会被 React 的 value tracker 吞掉 —— React 给实例的 value 装了
        //      tracker，直接赋值后 React 认为「值没变」，onChange 不触发，state 不更新
        //   b) 改完一个 React 会重渲染，旧句柄作废 —— 再用旧句柄 select() 静默无效
        //   c) 页面同时渲染「可见 + 隐藏」两份控件，querySelector 命中隐藏那份，
        //      读回/校验全部对不上可见 UI（2026-10-29：日志说填了 22，界面显示 28，
        //      提交上去的自然是错的表单数据 → Meta 收下也不建号）
        //   d) 点选项的坐标会因虚拟滚动错行（要 15 点成 14），所以必须回读校验
        // 所以：主路径 = 点可见 combobox → 点可见选项（React 自己 onChange，隐藏 select 同步）；
        //       兜底 = 原型 setter + input/change 事件（绕开 tracker）。
        const readCombobox = async (label) => browserService.page.evaluate((l) => {
            const list = Array.from(document.querySelectorAll(`[role="combobox"][aria-label="${l}"]`));
            const vis = list.find((n) => {
                if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                const r = n.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return false;
                const cs = getComputedStyle(n);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
            }) || list[0];
            return vis ? (vis.innerText || '').trim() : '';
        }, label).catch(() => '');

        // 读原生 select 的选中值 —— 这才是真正会被提交的表单值
        const readNativeSelects = async () => browserService.page.evaluate(() => Array.from(
            document.querySelectorAll('select')
        ).map((s) => {
            const o = s.options[s.selectedIndex];
            return { text: o ? (o.text || '').trim() : '', visible: !!s.offsetParent };
        })).catch(() => []);

        // React 感知地设置隐藏原生 select（生日三项的表单真值，Year 含全部 150 个年份选项）：
        // 用「原型 setter + change 事件」写入，绕开 React 的 value tracker 回滚。
        const setNativeSelect = async (rx) => {
            const handles = await browserService.page.$$('select').catch(() => []);
            for (const h of handles) {
                const opts = await h.$$eval('option', os => os.map((o) => ({ t: (o.text || '').trim(), v: o.value }))).catch(() => []);
                const o = opts.find((x) => rx.test(x.t));
                if (!o) continue;
                const done = await h.evaluate((el, v) => {
                    const proto = Object.getPrototypeOf(el);
                    const protoSetter = Object.getOwnPropertyDescriptor(proto, 'value');
                    const instSetter = Object.getOwnPropertyDescriptor(el, 'value');
                    const setter = (protoSetter && protoSetter.set) ? protoSetter.set : (instSetter && instSetter.set);
                    if (setter) setter.call(el, v); else el.value = v;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    return el.value === v;
                }, o.v).catch(() => false);
                if (done) { await SLEEP(rand(300, 600)); return true; }
            }
            return false;
        };

        // 填一个下拉：点开 → 滚屏找选项 → 点它 → 回读校验（最多 3 轮）
        const pickDropdown = async (triggerRx, optionRx, targetText, label, typed) => {
            for (let attempt = 1; attempt <= 3; attempt += 1) {
                const trig = await findTrigger(triggerRx);
                if (!trig) {
                    log(`[${index}/${COUNT}] ${label} 下拉没找到（第 ${attempt} 轮），跳过`);
                    return false;
                }
                await humanClick(browserService.page, trig.handle);
                await SLEEP(rand(700, 1200));

                let picked = '';
                for (let s = 0; s < 12 && !picked; s += 1) {
                    picked = await clickMatchByText(
                        ['[role="option"]', '[role="listbox"] li', '[role="listbox"] button', '[role="menu"] li'],
                        optionRx
                    );
                    if (picked) break;
                    if (!(await scrollListbox(1))) break;   // 滚不动了就别再试
                    await SLEEP(rand(260, 500));
                }
                if (!picked && typed) {
                    // 键盘兜底：原生 select / 多数 listbox 都支持输入跳转
                    await browserService.page.keyboard.type(String(typed), { delay: rand(60, 130) }).catch(() => {});
                    await SLEEP(rand(300, 600));
                    await browserService.page.keyboard.press('Enter').catch(() => {});
                    picked = '（键盘）' + typed;
                }
                await SLEEP(rand(500, 900));

                // 回读：三个触发器的文字里出现目标值 = 真的选上了
                const texts = await triggerTexts();
                const ok = texts.some(t => t === String(targetText))
                    || texts.some(t => new RegExp(`^${targetText}$`, 'i').test(t));
                log(`[${index}/${COUNT}] 下拉 ${label} ${trig.text} -> ${picked || '未找到选项'}｜校验 ${ok ? 'OK' : '未生效'}`);
                if (ok) return true;
                await browserService.page.keyboard.press('Escape').catch(() => {});
                await SLEEP(rand(300, 600));
            }
            return false;
        };

        // ===== 生日三项 =====
        // Muse 资料页是「隐藏原生 select + 自定义 combobox 按钮」双轨 UI（2026-10-28 探针确认）：
        // 只写 select 会被 React 立刻回滚（实测「日」被恢复成默认值 28），必须点按钮选，React 再同步 select。
        // 三个按钮都带 aria-label="Month|Day|Year"，是最稳的锚点。
        const MONTH_RX = '(January|February|March|April|May|June|July|August|September|October|November|December)';
        const monthRx = new RegExp(`^(${bday.monthName}|${bday.month}\\s*月)$`, 'i');
        const monthOk = (t) => monthRx.test(String(t || ''));
        const yearRx = new RegExp(`^${bday.year}$`);
        const dayRx = new RegExp(`^${bday.day}$`);

        const pickByLabel = async (label, rx, typed) => {
            const sel = `[role="combobox"][aria-label="${label}"]`;
            for (let attempt = 1; attempt <= 3; attempt += 1) {
                // 只取可见的那份（隐藏副本点了也没用）
                const btn = await browserService.page.evaluateHandle((s) => {
                    const list = Array.from(document.querySelectorAll(s));
                    return list.find((n) => n.offsetParent !== null) || list[0] || null;
                }, sel).catch(() => null);
                const btnEl = btn && btn.asElement ? btn.asElement() : null;
                if (!btnEl) return false;
                const cur = await btnEl.evaluate(n => (n.innerText || '').trim()).catch(() => '');
                if (rx.test(cur)) return true;
                await humanClick(browserService.page, btnEl);
                await SLEEP(rand(600, 1000));
                let hit = '';
                for (let s = 0; s < 14 && !hit; s += 1) {
                    hit = await clickMatchByText(['[role="option"]'], rx);
                    if (hit) break;
                    // 日期/年份列表很长，滚一屏再找（虚拟滚动只渲染视口内的项）
                    if (!(await scrollListbox(1))) break;
                    await SLEEP(rand(220, 420));
                }
                if (!hit && typed !== undefined && typed !== null) {
                    // 滚不到就用键盘跳（listbox 普遍支持输入定位）
                    await browserService.page.keyboard.type(String(typed), { delay: rand(60, 130) }).catch(() => {});
                    await SLEEP(rand(300, 600));
                    await browserService.page.keyboard.press('Enter').catch(() => {});
                    hit = `键盘:${typed}`;
                }
                await SLEEP(rand(500, 900));
                const now = await readCombobox(label);
                log(`[${index}/${COUNT}] 生日 ${label}: ${cur} -> ${now || '?'}${hit ? '' : '（没找到选项）'}`);
                if (rx.test(now)) return true;
                await browserService.page.keyboard.press('Escape').catch(() => {});
                await SLEEP(rand(300, 600));
            }
            return false;
        };

        // ===== 阶段 2：生日页 =====
        // 本页没有可见生日下拉 → 说明还在姓名页或页面已跳走，跳过整段
        let fMonth = false;
        let fDay = false;
        let fYear = false;
        const onBirthdayPage = hasBirthdayBoxes >= 3;
        if (!onBirthdayPage) {
            log(`[${index}/${COUNT}] 本页无生日下拉（可见=${hasBirthdayBoxes}），跳过生日填写`);
        }

        if (onBirthdayPage) {
        // 主路径：直接写隐藏原生 select（Month/Day/Year 三项都有，Year 含全部 150 个年份选项，是表单真值）。
        // 用 React 兼容的「原型 setter + change 事件」写入，比 combobox 点选更稳（虚拟滚动够不到老年份）。
        fMonth = await setNativeSelect(monthRx);
        fDay = await setNativeSelect(dayRx);
        fYear = await setNativeSelect(yearRx);
        log(`[${index}/${COUNT}] 原生 select 主路径: 月=${fMonth ? 'OK' : '失败'} 日=${fDay ? 'OK' : '失败'} 年=${fYear ? 'OK' : '失败'}`);

        // 兜底：combobox 点选（UI 同步，处理原生 setter 被 React 回滚的极端情况）
        if (!fMonth) fMonth = await pickByLabel('Month', monthRx, null);
        if (!fDay) fDay = await pickByLabel('Day', dayRx, bday.day);
        if (!fYear) fYear = await pickByLabel('Year', yearRx, bday.year);
        if (!fMonth) fMonth = await pickDropdown(new RegExp(MONTH_RX), monthRx, bday.monthName, '月', null);
        if (!fDay) fDay = await pickDropdown(/^\d{1,2}$/, dayRx, bday.day, '日', bday.day);
        if (!fYear) fYear = await pickDropdown(/^\d{4}$/, yearRx, bday.year, '年', bday.year);

        await shot('profile-filled');
        // 最终校验：以隐藏原生 select 的选中值（表单真值）为准
        const natVals = await readNativeSelects();
        const monthSel = natVals[0] ? String(natVals[0].text) : '';
        const daySel = natVals[1] ? String(natVals[1].text) : '';
        const yearSel = natVals[2] ? String(natVals[2].text) : '';
        const uiMonth = await readCombobox('Month');
        const uiDay = await readCombobox('Day');
        const uiYear = await readCombobox('Year');
        log(`[${index}/${COUNT}] 生日表单值(真值): 月=${monthSel} 日=${daySel} 年=${yearSel}`);
        log(`[${index}/${COUNT}] 生日 UI 值: 月=${uiMonth} 日=${uiDay} 年=${uiYear}`);
        const natOk = monthRx.test(monthSel) && dayRx.test(daySel) && yearRx.test(yearSel);
        log(`[${index}/${COUNT}] 生日校验: 表单=${natOk ? 'OK' : '不一致'}`);
        fMonth = fMonth && monthRx.test(monthSel);
        fDay = fDay && dayRx.test(daySel);
        fYear = fYear && yearRx.test(yearSel);
        log(`[${index}/${COUNT}] 生日填充结果: 年=${fYear ? 'OK' : '失败'} 月=${fMonth ? 'OK' : '失败'} 日=${fDay ? 'OK' : '失败'}`);
        }   // end 阶段 2 生日页

        // ===== 资料页兜底状态机（顺序无关 + 渐进渲染）=====
        // OTP 跳转后页面可能渐进渲染（名字框晚几秒才出来），且 Meta 流程可能是「生日先→名字后」分步。
        // 上面两段已按首检填了名/生日；这里再轮询补齐：缺失项→点前进按钮进下一步→重检，直到两项都齐。
        let nameDone = !!(nameVals && nameVals.first && nameVals.last);
        let bdayDone = !!(fMonth && fDay && fYear);
        // nameAvailable/bdayAvailable：本账号流程里「是否出现过」该区域。
        // 名字框可能根本不出现（流程变体：生日页→Confirm→引导页→Get started 直接建号），
        // 这时不应因缺名而判 profile_incomplete——只在「出现过却没填进」时才判失败。
        let nameAvailable = !!(nameVals && nameVals.first || nameVals && nameVals.last) || nameDone;
        let bdayAvailable = !!(fMonth || fDay || fYear) || bdayDone;
        const detectProfile = async () => browserService.page.evaluate(() => {
            const vis = (n) => {
                if (!n) return false;
                if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                const r = n.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return false;
                const cs = getComputedStyle(n);
                return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
            };
            const nameInputs = Array.from(document.querySelectorAll('input[autocomplete="given-name"], input[autocomplete="family-name"]')).filter(vis).length;
            const bdayBoxes = Array.from(document.querySelectorAll('[role="combobox"][aria-label="Month"], [role="combobox"][aria-label="Day"], [role="combobox"][aria-label="Year"]')).filter(vis).length;
            return { nameInputs, bdayBoxes };
        }).catch(() => ({ nameInputs: 0, bdayBoxes: 0 }));
        const fillNameAgain = async () => {
            const d = await detectProfile();
            if (d.nameInputs < 2) return false;
            await humanType(browserService.page, ['input[autocomplete="given-name"]', 'input[placeholder="名"]', 'input[placeholder*="First"]'], first);
            await SLEEP(rand(300, 700));
            await humanType(browserService.page, ['input[autocomplete="family-name"]', 'input[placeholder="姓"]', 'input[placeholder*="Last"]'], last);
            let nv = await readNames();
            if (!nv.first || !nv.last) {
                const fixed = await browserService.page.evaluate(([f, l]) => {
                    const __isVis = (n) => {
                        if (!n) return false;
                        if (n.closest && n.closest('[aria-hidden="true"]')) return false;
                        const r = n.getBoundingClientRect();
                        if (!(r.width > 0 && r.height > 0)) return false;
                        const cs = getComputedStyle(n);
                        return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
                    };
                    const fill = (sel, val) => {
                        const list = Array.from(document.querySelectorAll(sel));
                        const vis = list.filter(__isVis);
                        const el = vis[0] || list[0];
                        if (!el) return false;
                        el.focus(); el.click();
                        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                        setter.call(el, val);
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                        el.dispatchEvent(new Event('change', { bubbles: true }));
                        el.blur();
                        return el.value === val;
                    };
                    return {
                        first: fill('input[autocomplete="given-name"], input[placeholder="名"], input[placeholder*="First"]', f),
                        last: fill('input[autocomplete="family-name"], input[placeholder="姓"], input[placeholder*="Last"]', l),
                    };
                }, [first, last]).catch(() => ({}));
                await SLEEP(rand(400, 800));
                nv = await readNames();
            }
            log(`[${index}/${COUNT}] 兜底姓名: ${nv.first || '空'} / ${nv.last || '空'}`);
            return !!(nv.first && nv.last);
        };
        const fillBdayAgain = async () => {
            const d = await detectProfile();
            if (d.bdayBoxes < 3) return false;
            let fm = await pickByLabel('Month', monthRx, null);
            let fd = await pickByLabel('Day', dayRx, bday.day);
            let fy = await pickByLabel('Year', yearRx, bday.year);
            if (!fm || !fd || !fy) {
                const tries = [['Year', new RegExp(`^${bday.year}$`), 'fy'], ['Month', monthRx, 'fm'], ['Day', new RegExp(`^${bday.day}$`), 'fd']];
                for (const [label, rx, flag] of tries) {
                    if ({ fy, fm, fd }[flag]) continue;
                    const ok = await setNativeSelect(rx);
                    log(`[${index}/${COUNT}] 原生 select 兜底 ${label}: ${ok ? '已写入' : '失败'}`);
                    await SLEEP(rand(400, 800));
                }
                fy = fy || await pickByLabel('Year', yearRx, bday.year);
                fm = fm || await pickByLabel('Month', monthRx, null);
                fd = fd || await pickByLabel('Day', dayRx, bday.day);
            }
            if (!fm) fm = await pickDropdown(new RegExp(MONTH_RX), monthRx, bday.monthName, '月', null);
            if (!fd) fd = await pickDropdown(/^\d{1,2}$/, dayRx, bday.day, '日', bday.day);
            if (!fy) fy = await pickDropdown(/^\d{4}$/, yearRx, bday.year, '年', bday.year);
            await shot('profile-filled');
            const uiVals = { month: await readCombobox('Month'), day: await readCombobox('Day'), year: await readCombobox('Year') };
            const natVals = await readNativeSelects();
            log(`[${index}/${COUNT}] 兜底生日 UI: 月=${uiVals.month} 日=${uiVals.day} 年=${uiVals.year}`);
            const uiOk = monthOk(uiVals.month) && dayRx.test(uiVals.day) && yearRx.test(uiVals.year);
            const natOk = natVals.length >= 3 && natVals.some((v) => v.text === String(bday.day));
            log(`[${index}/${COUNT}] 兜底生日: 年=${fy ? 'OK' : '失败'} 月=${fm ? 'OK' : '失败'} 日=${fd ? 'OK' : '失败'}${uiOk && natOk ? '' : ' (不一致)'}`);
            fMonth = fm; fDay = fd; fYear = fy;
            return !!(fm && fd && fy);
        };
        // 前进按钮集合：覆盖「Confirm(生日页提交) / Continue / Next / Get started(引导页最终建号) /
        // 创建账户」等流程变体。Meta/Muse 流程不止一种：可能名+生日同屏一步提交，
        // 也可能「生日页→Confirm→引导页(A few things to know)→Get started 直接建号」。
        const FORWARD_RX = /^(继续|下一步|确认|Confirm|Next|Get started|开始|Create account|创建账户)$/i;
        for (let guard = 0; guard < 8 && !(nameDone && bdayDone); guard += 1) {
            // 早退：Meta 已弹「建号被拒」(Something went wrong / can't create a new account)
            // 则立即跳出，不再连点 Confirm——无意义轰炸只会加重 IP 信誉惩罚。
            const preCheck = await dumpPage(browserService.page, `资料页早检${guard + 1}`);
            const preStatus = classifyFinal(preCheck);
            if (preStatus === 'rate_limited' || preStatus === 'account_rejected') {
                log(`[${index}/${COUNT}] 资料页第${guard + 1}轮: Meta 已拒建号(${preStatus})，早退不再点击`);
                break;
            }
            const d = await detectProfile();
            if (d.nameInputs >= 2) nameAvailable = true;
            if (d.bdayBoxes >= 3) bdayAvailable = true;
            if (d.nameInputs >= 2 && !nameDone) nameDone = await fillNameAgain();
            if (d.bdayBoxes >= 3 && !bdayDone) bdayDone = await fillBdayAgain();
            if (nameDone && bdayDone) break;
            // 同屏但某项没填齐 → 等渲染/重填，别乱点前进（点了会空提交）
            const bothPresent = d.nameInputs >= 2 && d.bdayBoxes >= 3;
            if (bothPresent && !(nameDone && bdayDone)) {
                log(`[${index}/${COUNT}] 资料页第${guard + 1}轮: 同屏名=${nameDone ? 'OK' : '缺'} 生日=${bdayDone ? 'OK' : '缺'}，等渲染/重填`);
                await SLEEP(rand(4000, 6000));
                continue;
            }
            // 分步/引导页：点前进按钮进入下一步（含 Get started 最终建号）
            const adv = await humanClickByText(browserService.page, FORWARD_RX);
            log(`[${index}/${COUNT}] 资料页第${guard + 1}轮: 名=${nameDone ? 'OK' : '缺'} 生日=${bdayDone ? 'OK' : '缺'} 前进=${adv || '无按钮'}`);
            if (!adv) await SLEEP(rand(4000, 6000));
        }
        log(`[${index}/${COUNT}] 资料页补齐结果: 名=${nameDone ? 'OK' : '缺'} 生日=${bdayDone ? 'OK' : '缺'}`);

        // 手动提交模式：剩下的步骤留给人点（判定「拒建号」是谁的责任）
        if (MANUAL_CONFIRM) {
            log('================ 请现在到浏览器窗口里点 Confirm（后续步骤也由你点完）================');
            log('脚本最多等 4 分钟，看到账号建好/被拒就自动接管判定');
            let mp = null;
            let mst = 'profile_pending';
            const deadline = Date.now() + 4 * 60 * 1000;
            while (Date.now() < deadline) {
                await SLEEP(4000);
                mp = await dumpPage(browserService.page, '手等终态');
                mst = classifyFinal(mp);
                if (mst !== 'profile_pending' && mst !== 'unknown') break;
            }
            await shot('final');
            appendResult({ ...base, email, status: mst, finalUrl: mp?.url, manualConfirm: true });
            log(`[${index}/${COUNT}] 手动提交终态: ${mst} | ${mp?.url} | ${(mp?.alerts || mp?.text || '').substring(0, 150)}`);
            return mst;
        }

        // 资料页还没提交就被拒（弹窗已在）→ 直接判死，不再空点提交
        const preFinal = await dumpPage(browserService.page, '提交前');
        const preStatus = classifyFinal(preFinal);
        if (preStatus === 'account_rejected' || preStatus === 'rate_limited') {
            appendResult({ ...base, email, status: preStatus, finalUrl: preFinal?.url });
            log(`[${index}/${COUNT}] 终态: ${preStatus}（Meta 在建号阶段就拒了，资料页还没提交） | ${(preFinal?.alerts || preFinal?.text || '').substring(0, 150)}`);
            return preStatus;
        }
        // 只在「该区域出现过却没填进」时才判 profile_incomplete；
        // 若流程压根没出现名字框（生日页→引导页→Get started 建号变体），不因此放弃提交。
        if ((bdayAvailable && !bdayDone) || (nameAvailable && !nameDone)) {
            await shot('profile-incomplete');
            appendResult({ ...base, email, status: 'profile_incomplete', finalUrl: preFinal?.url });
            log(`[${index}/${COUNT}] 终态: profile_incomplete（名 avail=${nameAvailable} done=${nameDone} 生日 avail=${bdayAvailable} done=${bdayDone}）`);
            return 'profile_incomplete';
        }

        // 最终提交：先 blur，再按文字精确点「Confirm」；找不到就只点表单内的提交按钮，
        // 绝不退化成「点最后一个按钮」（那是左上角返回箭头，点了直接弹回落地页）
        await blurActive(browserService.page);
        try {
            const __bs2 = await browserService.page.evaluate(() => Array.from(document.querySelectorAll('button, [role="button"]'))
                .map(b => ({ t: (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 30), dis: b.disabled, vis: !!b.offsetParent }))
                .filter(b => b.t));
            log(`[${index}/${COUNT}] [诊断] 提交前按钮=${JSON.stringify(__bs2)}`);
        } catch (_) {}

        // 抓包：此前从没看过 Confirm 到底发了什么请求、服务端回了什么。
        // 挂了 CDP 监听 /api/ 的 POST + 响应体，直接看真实报文。
        const netEvents = [];
        let cdp = null;
        try {
            cdp = await browserService.page.target().createCDPSession();
            await cdp.send('Network.enable');
            cdp.on('Network.requestWillBeSent', (e) => {
                const u = e.request.url || '';
                if (/\/api\/|\/graphql/i.test(u) && e.request.method === 'POST') {
                    netEvents.push({ dir: 'req', url: u, body: String(e.request.postData || '').slice(0, 1200) });
                }
            });
            cdp.on('Network.responseReceived', async (e) => {
                const u = e.response.url || '';
                if (!/\/api\/|\/graphql/i.test(u)) return;
                let body = '';
                try { body = (await cdp.send('Network.getResponseBody', { requestId: e.requestId })).body || ''; } catch (_) { /* ignore */ }
                netEvents.push({ dir: 'res', url: u, status: e.response.status, body: body.slice(0, 1200) });
            });
        } catch (e) {
            log(`[${index}/${COUNT}] 抓包开启失败（不影响主流程）: ${e.message}`);
        }

        let finalHit = await humanClickByText(browserService.page, /^(确认|Confirm|Create account|创建账户|Get started|开始)$/i);
        if (!finalHit) {
            finalHit = await browserService.page.evaluate(() => {
                const form = document.querySelector('form');
                if (!form) return '';
                const btns = Array.from(form.querySelectorAll('button, [role="button"]'))
                    .filter(b => b.offsetParent !== null && (b.innerText || '').trim());
                const submit = form.querySelector('button[type="submit"]')
                    || btns.find(b => /^(确认|confirm|创建|create|continue|继续)$/i.test((b.innerText || '').trim()));
                if (!submit) return '';
                submit.scrollIntoView({ block: 'center' });
                submit.click();
                return (submit.innerText || '').trim();
            }).catch(() => '');
        }
        log(`[${index}/${COUNT}] 已点提交: ${finalHit || '没找到提交按钮'}`);

        // 轮询终态：Meta 的拒绝弹窗可能几秒后才弹，别只看第一眼
        let p4 = null;
        let status = 'unknown';
        for (let i = 0; i < 6; i += 1) {
            await SLEEP(i === 0 ? rand(9000, 12000) : rand(4000, 6000));
            p4 = await dumpPage(browserService.page, `终态${i + 1}`);
            status = classifyFinal(p4);
            if (status === 'success' || status === 'region_blocked') break;
            if (status === 'rate_limited' || status === 'account_rejected' || status === 'landing_bounced') break;  // 已定局，别再等
        }
        await shot('final');
        // 把抓到的真实报文落盘 + 打日志：这是判断「Meta 到底收没收到正确资料」的唯一硬证据
        let builtToken = '';
        let builtAccountId = '';
        if (netEvents.length) {
            const netFile = path.join(DATA_DIR, `muse-net-${index}-${Date.now()}.json`);
            try {
                fs.writeFileSync(netFile, JSON.stringify(netEvents, null, 1), 'utf8');
                log(`[${index}/${COUNT}] 抓包 ${netEvents.length} 条 → ${netFile}`);
            } catch (_) { /* ignore */ }
            for (const ev of netEvents) {
                if (ev.dir === 'req') log(`[${index}/${COUNT}] → POST ${ev.url.slice(0, 110)} | ${ev.body.slice(0, 220)}`);
                else log(`[${index}/${COUNT}] ← ${ev.status} ${ev.url.slice(0, 110)} | ${String(ev.body).slice(0, 220)}`);
            }
            // register-completion 返回 200 = Meta 账号真建成了，token 必须留���
            // （后面地区闸/激活可能不过，但账号本身是可用的，别白白丢掉）
            const comp = netEvents.find((e) => e.dir === 'res' && /register-completion/.test(e.url) && e.status === 200);
            if (comp) {
                try {
                    const d = JSON.parse(comp.body);
                    const m = d.auth_meta_session || d.data?.auth_meta_session || {};
                    builtToken = m.frl_access_token || d.access_token || '';
                    builtAccountId = m.frl_account_id || '';
                    log(`[${index}/${COUNT}] ★ Meta 账号已创建 account_id=${builtAccountId} token=${builtToken ? builtToken.slice(0, 12) + '...' : '无'} redirect_to=${d.redirect_to || '-'}`);
                } catch (_) { /* ignore */ }
            }
            const chk = netEvents.find((e) => e.dir === 'res' && /\/api\/auth\/check/.test(e.url));
            if (chk && chk.status !== 200) log(`[${index}/${COUNT}] ★ auth/check ${chk.status} ${String(chk.body).slice(0, 120)}`);
        } else {
            log(`[${index}/${COUNT}] 抓包 0 条 —— Confirm 根本没发出 /api/ 请求（点击没生效或被前端拦）`);
        }
        // 注册成功才走后续步骤（地区闸/资料页未完都不碰）
        let inviteStep = null;
        let cardStep = null;
        if (status === 'success') {
            // 48 小时兑换窗从建号即开始：先兑邀请码（想填哪个填哪个），再走绑卡
            inviteStep = await redeemInvite(browserService.page, index, shot, nextInviteCode());
            cardStep = await runCardStep(browserService.page, index, shot);
        } else if (status === 'age_verification') {
            // ===== 账号已建，卡在年龄验证（/access/verification）=====
            // Meta 注册后的强制信用卡 $1 授权步骤（验证成年），不是地区闸。
            // 复用现有 runCardStep 填当前页卡表单（认 Stripe cc-number/cc-exp/cc-csc + 账单 ZIP）。
            log(`[${index}/${COUNT}] ★ 账号已建，进入年龄验证（/access/verification），开始填卡`);
            cardStep = await runCardStep(browserService.page, index, shot);
        } else if (builtToken && status === 'region_blocked') {
            // ===== 账号建成了但被地区闸拦在 /access =====
            // 根因（前端源码证实）：/api/auth/check 返回 403 activation → 跳 /access，
            // 这是「准入漏斗」入口，且提示 "not available in your country" = 纯 IP 地理/信誉闸。
            // 邀请码是漏斗后续步骤（/access/invite），**解不开地区闸**——
            // 所以这里不浪费时间兑换，直接把建好的账号（token/accountId）落盘保住，
            // 交由主循环换出口 IP 重跑（2026-10-28 用另一个住宅 IP 就成功过）。
            // 注意：同一账号之后用干净住宅 IP 重新访问 /api/auth/check 也可能翻盘，
            // 因此账号本身（accessToken/accountId）已写入结果文件，不会丢。
            log(`[${index}/${COUNT}] ★ 地区闸拦截（纯 IP 问题，非账号问题）：账号已建好，token/accountId 已落盘`);
            log(`[${index}/${COUNT}]   下一步：主循环换出口 IP 重试（换到 Meta 信任的住宅 IP 即过闸）`);
        }
        appendResult({
            ...base, email, status, finalUrl: p4?.url, invite: inviteStep, card: cardStep,
            accessToken: builtToken || undefined,
            accountId: builtAccountId || undefined,
        });
        log(`[${index}/${COUNT}] 终态: ${status} | ${p4?.url}${inviteStep ? ` | 邀请码: ${inviteStep.status}` : ''}${cardStep ? ` | 绑卡: ${cardStep.status}` : ''} | ${p4?.text?.substring(0, 100)}`);
        return status;
    } finally {
        await browserService.close().catch(() => {});
    }
}

(async () => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    log(`模式=${MODE}，数量=${COUNT}，邮箱后端=${config.mailProvider}，邀请码=${describeInviteStrategy()}，结果文件=${RESULT_FILE}`);

    // 代理轮换器（本机 Clash 多节点，一号一节点）；不可用时退化为单节点
    try {
        rotator = ProxyRotator.fromConfig(config);
        if (rotator) {
            await rotator.syncCursor();
            log(`代理轮换已启用: ${rotator.nodes.length} 个美国节点，分组=${rotator.group}`);
        }
    } catch (e) {
        log('代理轮换初始化失败，使用单节点: ' + e.message);
    }

    // 链式代理：本机起 HTTP 代理，经上游(Clash)连目标代理(CliProxy)，绕大陆源 IP 限制
    // 接管模式不用它：指纹窗口自带美国代理，邮箱接口走本机直连即可
    if (DRIVER !== 'attach' && config.proxyChain && config.proxyHost && config.proxyUpstreamHost) {
        const { startChainProxy } = require('../src/chainProxy');
        // 一个账号一个粘性会话（= 一个出口 IP）。
        // CliProxy 账号默认「每请求换 IP」，多步注册会因 IP 漂移被判异常；
        // 拼上 -sid-<唯一>-t-<分钟> 后整轮固定同一出口，下一个账号换新 sid → 换新 IP。
        startChainForAccount = (tag) => {
            let targetUser = config.proxyUsername;
            let stickyNote = '轮换IP';
            if (config.proxyStickySession !== false && targetUser && !/-sid-/.test(targetUser)) {
                const sid = config.proxyStickySid || `${tag}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
                targetUser = `${targetUser}-sid-${sid}-t-${config.proxyStickyMinutes || 15}`;
                stickyNote = `粘性IP sid=${sid} 保持${config.proxyStickyMinutes || 15}分钟`;
            }
            if (chainServer) {
                try { chainServer.close(); } catch (_) { /* ignore */ }
                chainServer = null;
            }
            chainServer = startChainProxy({
                listenPort: config.proxyChainListenPort,
                upstream: { host: config.proxyUpstreamHost, port: config.proxyUpstreamPort, type: config.proxyUpstreamType },
                target: { host: config.proxyHost, port: config.proxyPort, username: targetUser, password: config.proxyPassword },
            });
            effectiveProxy = { host: '127.0.0.1', port: config.proxyChainListenPort };
            log(`链式代理: 浏览器/邮箱 → 127.0.0.1:${config.proxyChainListenPort} → 上游 ${config.proxyUpstreamHost}:${config.proxyUpstreamPort} → 目标 ${config.proxyHost}:${config.proxyPort}（${stickyNote}）`);
        };
        try {
            startChainForAccount('muse');
        } catch (e) {
            log('链式代理启动失败，回退直连代理: ' + e.message);
        }
    }

    const tally = {};
    // 撞到地区闸/限流就换出口 IP 重跑同一序号（新邮箱+新 profile+新 IP）；
    // Muse 准入（/api/auth/check 403 activation）看出口 IP，
    // 2026-10-28 用另一个住宅 IP 就成功过 → 换到 Meta 信任的住宅 IP 即过闸。
    // 每个账号最多 IP_RETRY 次额外重试（总尝试 = 1 + IP_RETRY）。
    const RETRYABLE = new Set(['region_blocked', 'rate_limited']);
    const rotateIp = async (tag) => {
        if (chainServer) { try { chainServer.close(); } catch (_) { /* ignore */ } chainServer = null; }
        if (startChainForAccount) {
            try {
                startChainForAccount(tag);
                await SLEEP(2500);
                log(`已换出口 IP（${tag}）`);
            } catch (e) { log(`换 IP 失败: ${e.message}`); }
        }
    };
    // 崩溃核对（缺口⑤）：上次进程中断的任务在这里回收邮箱/卡；不可自动回收的标记 review 留人核
    try {
        const rec = taskStore.reconcile({
            staleSeconds: 1800,
            releaseEmailFn: (email, source) => {
                try { require('../src/mailProviders').releaseEmail(email, 'available'); } catch (_) { /* ignore */ }
            },
            releaseCardFn: (cardId) => {
                try { releaseCard(cardId, 'available', '进程中断回收（未提交绑卡）'); } catch (_) { /* ignore */ }
            },
        });
        if (rec.scanned > 0) log(`[启动] 崩溃核对: ${rec.scanned} 个中断任务已处理 ${JSON.stringify(rec.actions)}`);
    } catch (e) { log(`[启动] 崩溃核对失败(不阻断): ${e.message}`); }
    // Outbox 补投（缺口⑤）：上次没发出去的外部动作（如 opc 标记售出）在这里补上
    try {
        const ob = await outbox.retryPending(require('../src/supplyChain').getOutboxHandlers());
        if (ob.retried > 0) log(`[启动] outbox 补投: ${ob.ok}/${ob.retried} 成功`);
    } catch (e) { log(`[启动] outbox 补投失败(不阻断): ${e.message}`); }
    for (let i = 1; i <= COUNT; i += 1) {
        // do-while：先跑一次，撞到可重试状态(地区闸/限流)且还有次数才换 IP 重跑。
        // 总尝试次数 = 1 + IP_RETRY；每次重跑都是新邮箱+新 profile+新出口 IP。
        const maxAttempts = 1 + IP_RETRY;
        let attempts = 0;
        let status = 'unknown';
        let canRetry = false;
        try {
            do {
                attempts += 1;
                status = await runOne(i);
                if (CURRENT_TASK) { try { taskStore.finish(CURRENT_TASK.taskId, 'done', status); } catch (_) {} }
                tally[status] = (tally[status] || 0) + 1;
                canRetry = RETRYABLE.has(status) && attempts < maxAttempts;
                if (canRetry) {
                    const waitMs = rand(8000, 15000);
                    log(`[${i}/${COUNT}] 第${attempts}次撞到 ${status}，${Math.round(waitMs / 1000)}s 后换出口 IP 再试（还剩 ${maxAttempts - attempts} 次）`);
                    await SLEEP(waitMs);
                    await rotateIp(`retry${i}-${attempts}${Date.now().toString(36)}`);
                }
            } while (canRetry);
        } catch (e) {
            tally.error = (tally.error || 0) + 1;
            if (CURRENT_TASK) { try { taskStore.finish(CURRENT_TASK.taskId, 'failed', String(e.message || e).substring(0, 200)); } catch (_) {} }
            appendResult({ index: i, mode: MODE, status: 'error', error: String(e.message || e).substring(0, 300), at: new Date().toISOString() });
            log(`[${i}/${COUNT}] 异常: ${e.message}`);
        }
    }
    log(`全部完成: ${JSON.stringify(tally)}`);
    process.exit(0);
})().catch((e) => {
    console.error(`[Muse] 失败: ${e.stack?.substring(0, 500) || e.message}`);
    process.exit(1);
});

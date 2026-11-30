/* 一次性工具：把 browserService.js 按职责拆成 src/browser/*.js 模块 + 瘦 facade */
const fs = require('fs');
const path = require('path');

const SRC = 'src/browserService.js';
const OUT_DIR = 'src/browser';
const lines = fs.readFileSync(SRC, 'utf8').split(/\r?\n/);

// ---------- 1. 解析方法边界 ----------
const methods = new Map(); // name -> { start, end (inclusive), sigLine }
for (let i = 0; i < lines.length; i++) {
    const m = /^    (async )?([a-zA-Z_]\w*)\(/.exec(lines[i]);
    if (!m) continue;
    const name = m[2];
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
        if (lines[j] === '    }') { end = j; break; }
    }
    if (end === -1) throw new Error(`方法 ${name} 找不到结束括号`);
    methods.set(name, { start: i, end, sig: lines[i], isAsync: !!m[1] });
}
console.log(`解析到 ${methods.size} 个方法:`, [...methods.keys()].join(', '));

// ---------- 2. 分组 ----------
const GROUPS = {
    'pageGuards.js': {
        title: '页面守卫与通用等待（safeGoto / Cloudflare / 按钮文本点击 / 各种 waitFor / 截图）',
        methods: ['safeGoto', 'waitForCloudflare', 'clickButtonByText', 'waitFor', 'waitForTextOnPage', 'waitForButtonByText', 'screenshot', 'normalizeComparableText', 'normalizePhoneDigits'],
    },
    'localLauncher.js': {
        title: '本机 Chrome 启动（puppeteer-real-browser）+ 残留进程清理 + profile 目录抢占',
        methods: ['launchLocal', 'cleanupStaleChrome'],
    },
    'fingerprintLauncher.js': {
        title: '指纹浏览器启动路径（API 建 profile 绑代理 → open → CDP 连接）+ profile 收尾',
        methods: ['launchFingerprint', 'closeFingerprintSession'],
    },
    'signupFlow.js': {
        title: 'OpenAI 注册业务流程（导航/国家选择/手机号/验证码/资料/提交/登录补全）',
        methods: ['clearChatGptSession', 'logInput', 'fillPasswordElement', 'fillPasswordInput', 'detectCredentialError',
            'checkVisibleCheckboxes', 'fillAboutYouAndSubmit', 'navigateToSignup', 'findCountrySelectRef', 'selectCountry',
            'clickPhoneSubmitButton', 'enterPhone', 'detectPageAfterPhone', 'enterSmsCode', 'completeProfile',
            'clickRealSubmitButton', 'clickSubmitButton', 'clickResendEmailButton', 'clearEmailCodeInput',
            'getPhoneCountry', 'getLocalPhoneNumber', 'loginAndCompleteProfile'],
    },
    'oauthFlow.js': {
        title: 'OAuth 授权流程（选号/账号冲突检测/授权页导航/登录授权）',
        methods: ['chooseExistingOAuthAccount', 'findPhoneConflictDetails', 'throwPhoneConflictError', 'assertNoPhoneConflict',
            'navigateToOAuth', 'openRegistrationEntry', 'oauthLoginAndAuthorize'],
    },
};

const RENAME = { launch: 'launchLocal', launchViaFingerprint: 'launchFingerprint' };
const REVERSE_RENAME = {};
for (const [k, v] of Object.entries(RENAME)) REVERSE_RENAME[v] = k;

function extract(name, { dropFingerprintBranch = false } = {}) {
    const original = REVERSE_RENAME[name] || name; // GROUPS 里可能用重命名后的名字
    const info = methods.get(original);
    if (!info) throw new Error(`方法不存在: ${original}`);
    const raw = lines.slice(info.start, info.end + 1);
    const originalSig = raw[0].trim(); // 签名行始终用原始那行
    let methodBody = raw.slice(1); // 去掉签名，剩下方法体
    if (dropFingerprintBranch) {
        // launch() 去掉开头指纹分支（注释 + if 块），从 let dir 开始
        const idx = methodBody.findIndex(l => l.trim().startsWith('let dir = this.browserOptions.userDataDir'));
        if (idx < 0) throw new Error('launch 里找不到 let dir 起点');
        methodBody = methodBody.slice(idx);
    }
    // 处理函数体
    const sig = originalSig;
    const fnName = RENAME[original] || original;
    const rest = methodBody.map(l => (l.startsWith('    ') ? l.slice(4) : l));
    let text = rest.join('\n');
    // this. → service.
    text = text.replace(/\bthis\./g, 'service.');
    // 方法内自调用修正
    text = text.replace('service.closeFingerprintSession()', 'closeFingerprintSession(service)');
    // require 路径修正（从 src/browser/ 出发）
    text = text.replace("require('./fingerprintBrowser')", "require('../fingerprintBrowser')");
    // 签名：class 方法语法搬到模块顶层，必须补 function 关键字 + 注入 service 参数 + 改名
    const sigWithService = /^async\s+/.test(sig)
        ? sig.replace(/async\s+(\w+)\s*\(/, `async function ${fnName}(service, `)
        : sig.replace(/(\w+)\s*\(/, `function ${fnName}(service, `);
    return `${sigWithService}\n${text}`;
}

// ---------- 3. 生成模块文件 ----------
const used = new Set();
for (const [file, def] of Object.entries(GROUPS)) {
    const chunks = [];
    for (const name of def.methods) {
        chunks.push(extract(name, { dropFingerprintBranch: REVERSE_RENAME[name] === 'launch' }));
        used.add(name);
    }
    let body = chunks.join('\n\n');
    // 按需补顶层依赖
    const needs = (re) => re.test(body);
    const header = [];
    header.push('/**');
    header.push(` * ${def.title}`);
    header.push(' * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），');
    header.push(' * 方法体逐字迁移，仅 this. → service.，行为零变化。');
    header.push(' */');
    if (needs(/(^|[^\w.])SLEEP\(/)) header.push("const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));");
    if (needs(/(^|[^\w.])fs\./)) header.push("const fs = require('fs');");
    if (needs(/(^|[^\w.])path\./)) header.push("const path = require('path');");
    if (needs(/(^|[^\w.])connect\(/)) header.push("const { connect } = require('puppeteer-real-browser');");
    if (needs(/(^|[^\w.])logInputValue\(/)) header.push("const { logInputValue } = require('../runLogger');");
    // 模块状态：profile 目录抢占（原 browserService.js 顶部）
    if (file === 'localLauncher.js') {
        header.push('');
        header.push('// 原 browserService.js 顶部的模块状态：并发 profile 目录抢占');
        header.push('const activeUserDataDirs = new Set();');
        header.push('let autoProfileCounter = 0;');
        header.push('');
        header.push('/** 释放一个 profile 目录占用（close 时调用） */');
        header.push('function releaseUserDataDir(dir) {');
        header.push('    activeUserDataDirs.delete(String(dir).toLowerCase());');
        header.push('}');
    }
    const exportsList = def.methods.concat(file === 'localLauncher.js' ? ['releaseUserDataDir'] : []);
    const out = `${header.join('\n')}\n\n${body}\n\nmodule.exports = {\n${exportsList.map(n => `    ${n},`).join('\n')}\n};\n`;
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, file), out);
    console.log(`生成 ${OUT_DIR}/${file} (${out.split('\n').length} 行)`);
}

// ---------- 4. 生成 facade ----------
const facadeMethods = [...used].filter(n => !['launchLocal', 'launchFingerprint', 'closeFingerprintSession', 'cleanupStaleChrome'].includes(n));
const groupOf = {};
for (const [file, def] of Object.entries(GROUPS)) for (const n of def.methods) groupOf[n] = file.replace(/\.js$/, '');
const importName = { pageGuards: 'guards', localLauncher: 'localLauncher', fingerprintLauncher: 'fingerprintLauncher', signupFlow: 'signup', oauthFlow: 'oauth' };

let facade = `/**
 * BrowserService 门面类（2026-10-27 拆分后）
 * 原 2600+ 行单文件按职责拆到 src/browser/：
 *   pageGuards.js        页面守卫与通用等待
 *   localLauncher.js     本机 Chrome 启动与清理
 *   fingerprintLauncher.js 指纹浏览器启动路径
 *   signupFlow.js        OpenAI 注册业务流程
 *   oauthFlow.js         OAuth 授权流程
 * 本类只保留：构造参数归一化、launch/close 路由、以及对外一致的委托方法。
 * 公开 API（方法名/入参/行为）与拆分前完全一致，调用方零改动。
 */
const path = require('path');
const config = require('./config');
const { logInputValue } = require('./runLogger');
const guards = require('./browser/pageGuards');
const localLauncher = require('./browser/localLauncher');
const fingerprintLauncher = require('./browser/fingerprintLauncher');
const signup = require('./browser/signupFlow');
const oauth = require('./browser/oauthFlow');

const MODULES = { guards, localLauncher, fingerprintLauncher, signup, oauth };

`;

// constructor + launch + close 原样保留（launch/close 改为路由）
facade += `class BrowserService {
    constructor(proxy, browserOptions = {}) {
        this.browser = null;
        this.page = null;
        this.proxy = proxy; // { host, port, username, password }
        const executablePath =
            browserOptions.chromePath ||
            browserOptions.edgePath ||
            config.chromePath ||
            config.edgePath ||
            process.env.CHROME_PATH ||
            '';
        this.browserOptions = {
            useChrome: browserOptions.useChrome ?? config.useChrome ?? true,
            chromePath: executablePath,
            userDataDir: (browserOptions.userDataDir !== undefined ? browserOptions.userDataDir : (config.browserUserDataDir || '')) ? path.resolve(browserOptions.userDataDir !== undefined ? browserOptions.userDataDir : (config.browserUserDataDir || '')) : '',
            incognito: browserOptions.incognito ?? config.browserIncognito ?? true,
            clearChatGptSession: browserOptions.clearChatGptSession ?? config.browserClearChatGptSession ?? false,
            // 地区伪装：locale 控制 --lang/Accept-Language/navigator.language，timezone 覆盖 CDP 时区
            locale: browserOptions.locale || 'zh-CN',
            timezone: browserOptions.timezone || '',
            // 指纹浏览器驱动：{ kind:'roxy'|'adspower'|'bit', settings, deleteAfterRun }
            // 配置后走指纹浏览器 API 建 profile（绑当前代理）→ open → puppeteer connectOverCDP
            fingerprint: browserOptions.fingerprint || null,
        };
        this.effectiveUserDataDir = '';
        this.fingerprintSession = null; // { driver, profileId, deleteAfterRun }
    }

    /**
     * 启动浏览器：指纹浏览器驱动优先，否则本机 Chrome（puppeteer-real-browser）
     */
    async launch() {
        if (this.browserOptions.fingerprint) {
            return fingerprintLauncher.launchFingerprint(this);
        }
        return localLauncher.launchLocal(this);
    }

    /**
     * 关闭浏览器 + 释放 profile 目录 + 指纹浏览器 profile 收尾
     */
    async close() {
        if (this.effectiveUserDataDir) {
            localLauncher.releaseUserDataDir(this.effectiveUserDataDir.toLowerCase());
        }
        if (this.browser) {
            await this.browser.close().catch(() => {});
            this.browser = null;
            this.page = null;
        }
        // 指纹浏览器：关浏览器后顺手 close profile +（配置了）删 profile
        await fingerprintLauncher.closeFingerprintSession(this);
    }

    async cleanupStaleChrome() {
        return localLauncher.cleanupStaleChrome(this);
    }
`;

// 委托方法（...args 原样转发，默认值在模块函数里生效）
// 关键：原方法是同步的，facade 委托也必须同步，否则调用方同步取值会拿到 Promise（行为回归）
const seen = new Set(['launch', 'close', 'cleanupStaleChrome']);
for (const name of facadeMethods) {
    if (seen.has(name)) continue;
    seen.add(name);
    const mod = importName[groupOf[name]];
    const kw = methods.get(name).isAsync ? 'async ' : '';
    facade += `\n    ${kw}${name}(...args) { return MODULES.${mod}.${name}(this, ...args); }\n`;
}
facade += `}\n\nmodule.exports = { BrowserService };\n`;
fs.writeFileSync(SRC, facade);
console.log(`生成 facade ${SRC} (${facade.split('\n').length} 行)`);

// ---------- 5. 自检：所有方法都有归属 ----------
const allNames = [...methods.keys()];
const unplaced = allNames.filter(n => !['constructor', 'launch', 'close'].includes(n) && !used.has(n) && !(RENAME[n] && used.has(RENAME[n])));
console.log('未安置的方法:', unplaced.length ? unplaced.join(', ') : '无 ✅');

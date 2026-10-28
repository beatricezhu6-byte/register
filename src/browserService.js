/**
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
const attachLauncher = require('./browser/attachLauncher');
const signup = require('./browser/signupFlow');
const oauth = require('./browser/oauthFlow');

const MODULES = { guards, localLauncher, fingerprintLauncher, attachLauncher, signup, oauth };

class BrowserService {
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
            // 接管模式：直接连上「用户手动打开」的指纹浏览器（CDP 端口），不走商家 API
            attachPort: parseInt(browserOptions.attachPort, 10) || 0,
        };
        this.effectiveUserDataDir = '';
        this.fingerprintSession = null; // { driver, profileId, deleteAfterRun }
        this.attachedSession = null;    // { port } 接管模式会话（收尾只 disconnect，不关窗口）
    }

    /**
     * 启动浏览器：接管已开窗口 > 指纹浏览器驱动 > 本机 Chrome
     */
    async launch() {
        if (this.browserOptions.attachPort) {
            return attachLauncher.launchAttached(this);
        }
        if (this.browserOptions.fingerprint) {
            return fingerprintLauncher.launchFingerprint(this);
        }
        return localLauncher.launchLocal(this);
    }

    /**
     * 关闭浏览器 + 释放 profile 目录 + 指纹浏览器 profile 收尾
     */
    async close() {
        // 接管模式：只断开 CDP，别把用户的指纹窗口关掉
        if (this.attachedSession) {
            await attachLauncher.detachAttached(this);
            return;
        }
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

    async safeGoto(...args) { return MODULES.guards.safeGoto(this, ...args); }

    async waitForCloudflare(...args) { return MODULES.guards.waitForCloudflare(this, ...args); }

    async clickButtonByText(...args) { return MODULES.guards.clickButtonByText(this, ...args); }

    async waitFor(...args) { return MODULES.guards.waitFor(this, ...args); }

    async waitForTextOnPage(...args) { return MODULES.guards.waitForTextOnPage(this, ...args); }

    async waitForButtonByText(...args) { return MODULES.guards.waitForButtonByText(this, ...args); }

    async screenshot(...args) { return MODULES.guards.screenshot(this, ...args); }

    normalizeComparableText(...args) { return MODULES.guards.normalizeComparableText(this, ...args); }

    normalizePhoneDigits(...args) { return MODULES.guards.normalizePhoneDigits(this, ...args); }

    async clearChatGptSession(...args) { return MODULES.signup.clearChatGptSession(this, ...args); }

    logInput(...args) { return MODULES.signup.logInput(this, ...args); }

    async fillPasswordElement(...args) { return MODULES.signup.fillPasswordElement(this, ...args); }

    async fillPasswordInput(...args) { return MODULES.signup.fillPasswordInput(this, ...args); }

    async detectCredentialError(...args) { return MODULES.signup.detectCredentialError(this, ...args); }

    async checkVisibleCheckboxes(...args) { return MODULES.signup.checkVisibleCheckboxes(this, ...args); }

    async fillAboutYouAndSubmit(...args) { return MODULES.signup.fillAboutYouAndSubmit(this, ...args); }

    async navigateToSignup(...args) { return MODULES.signup.navigateToSignup(this, ...args); }

    async findCountrySelectRef(...args) { return MODULES.signup.findCountrySelectRef(this, ...args); }

    async selectCountry(...args) { return MODULES.signup.selectCountry(this, ...args); }

    async clickPhoneSubmitButton(...args) { return MODULES.signup.clickPhoneSubmitButton(this, ...args); }

    async enterPhone(...args) { return MODULES.signup.enterPhone(this, ...args); }

    async detectPageAfterPhone(...args) { return MODULES.signup.detectPageAfterPhone(this, ...args); }

    async enterSmsCode(...args) { return MODULES.signup.enterSmsCode(this, ...args); }

    async completeProfile(...args) { return MODULES.signup.completeProfile(this, ...args); }

    async clickRealSubmitButton(...args) { return MODULES.signup.clickRealSubmitButton(this, ...args); }

    async clickSubmitButton(...args) { return MODULES.signup.clickSubmitButton(this, ...args); }

    async clickResendEmailButton(...args) { return MODULES.signup.clickResendEmailButton(this, ...args); }

    async clearEmailCodeInput(...args) { return MODULES.signup.clearEmailCodeInput(this, ...args); }

    getPhoneCountry(...args) { return MODULES.signup.getPhoneCountry(this, ...args); }

    getLocalPhoneNumber(...args) { return MODULES.signup.getLocalPhoneNumber(this, ...args); }

    async loginAndCompleteProfile(...args) { return MODULES.signup.loginAndCompleteProfile(this, ...args); }

    async chooseExistingOAuthAccount(...args) { return MODULES.oauth.chooseExistingOAuthAccount(this, ...args); }

    findPhoneConflictDetails(...args) { return MODULES.oauth.findPhoneConflictDetails(this, ...args); }

    async throwPhoneConflictError(...args) { return MODULES.oauth.throwPhoneConflictError(this, ...args); }

    async assertNoPhoneConflict(...args) { return MODULES.oauth.assertNoPhoneConflict(this, ...args); }

    async navigateToOAuth(...args) { return MODULES.oauth.navigateToOAuth(this, ...args); }

    async openRegistrationEntry(...args) { return MODULES.oauth.openRegistrationEntry(this, ...args); }

    async oauthLoginAndAuthorize(...args) { return MODULES.oauth.oauthLoginAndAuthorize(this, ...args); }
}

module.exports = { BrowserService };

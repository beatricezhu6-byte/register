/**
 * Meta / Muse.ai 站点适配器（声明式）
 *
 * 把 muse-register.js 里写死的 Meta 选择器 / 步骤 / 失败语料抽成配置，
 * 交给 src/sites/index.js 的通用引擎复用。新增别的网站 = 再写一份同类 adapter。
 *
 * 步骤序列与 muse-register.js runOne 对齐：开页 → 领邮箱 → 填邮箱 → 等验证码 →
 * 填验证码 → 填资料(姓名+生日) → 绑卡 → 兑换邀请码 → 终态判定。
 */
const { registerSite } = require('./index');

const adapter = {
    id: 'meta',
    name: 'Meta / Muse.ai',
    baseUrl: 'https://muse.ai/join',
    locale: 'en-US',
    timezone: 'America/New_York',
    emailProvider: undefined, // 用 config.mailProvider
    manualOtp: false,

    emailSelectors: [
        'input[placeholder="Mobile number or email"]',
        'input[aria-label="Mobile number or email"]',
        'input[autocomplete*="username"]',
        'input[type="email"]',
    ],
    continueRx: /继续|continue|sign\s?up|register|创建|next/i,
    otpSelectors: [
        'input[aria-label="6-digit security code"]',
        'input[autocomplete="one-time-code"]',
        'input[inputmode="numeric"]',
        'input[type="text"]',
    ],
    // 验证码提交后即进入资料页（姓名/生日）；以下正则命中即认为已到资料步
    profileRx: /完成账户创建|生日|birthday|create your account|finish creating/i,
    nameSelectors: [
        'input[autocomplete="given-name"]',
        'input[autocomplete="family-name"]',
        'input[name="name"]',
    ],
    // 生日由 3 个 combobox(Month/Day/Year) + 隐藏 select 组成（Meta 两页结构实测）
    fillBirthday: async (page, bday) => {
        // 月份名映射（Meta 用英文月）
        const months = ['January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December'];
        const monthName = months[(bday.month || 1) - 1];
        await page.evaluate((m, d, y) => {
            const setCombobox = (labelRx, value) => {
                const cbs = Array.from(document.querySelectorAll('[role="combobox"]'));
                const target = cbs.find((c) => labelRx.test((c.getAttribute('aria-label') || c.innerText || '').trim()));
                if (target) { target.click(); }
                const selects = Array.from(document.querySelectorAll('select'));
                const sel = selects.find((s) => labelRx.test((s.getAttribute('aria-label') || '').trim()));
                if (sel) {
                    const opt = Array.from(sel.options).find((o) => o.text.trim() === value || o.value === String(value));
                    if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
                }
            };
            setCombobox(/month/i, m);
            setCombobox(/day/i, String(d));
            setCombobox(/year/i, String(y));
        }, monthName, bday.day, bday.year).catch(() => {});
    },

    cardStep: {
        numberSelectors: ['input[name="cardnumber"], input[autocomplete="cc-number"]'],
        expirySelectors: ['input[name="exp-date"], input[autocomplete="cc-exp"]'],
        cvvSelectors: ['input[name="cvc"], input[autocomplete="cc-csc"]'],
        nameSelectors: ['input[name="card-name"], input[autocomplete="cc-name"]'],
        zipSelectors: ['input[name="postal"], input[autocomplete="postal-code"]'],
        submitRx: /^(订阅|subscribe|start|开始|continue|继续|确认|confirm|add card|save|支付|pay|绑定)/i,
        failRx: /declined|拒绝|card was declined|payment (was )?failed|invalid card|payment method was declined|unable to authorize|could ?n'?t be authorized|verification failed|支付失败|绑卡失败|卡被拒|wrong card|expired card|insufficient funds|does not support|security code is (incorrect|invalid)|card (number|details) (is )?invalid|card (has )?expired|card error|authentication failed|3d secure|the card (number|details) (is )?(incorrect|invalid)/i,
    },

    redeem: async (page, config) => {
        // 兑换邀请码：Meta 登录后 Settings → General → Usage → Redeem invite code。
        // 真实逻辑在 muse-register.js 的 openInviteRedeem / redeemInvite（未导出），
        // 故此处为骨架钩子：成功进入后跳兑换页填码。未配置邀请码则直接跳过。
        const code = (Array.isArray(config.museInviteCodes) && config.museInviteCodes[0])
            || config.museInviteCode;
        if (!code) return;
        await page.goto('https://muse.ai/settings/general', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 4000));
        // 找兑换输入框并填码（选择器占位，待实站校准）
        await page.evaluate((c) => {
            const inp = document.querySelector('input[placeholder*="invite" i], input[aria-label*="invite" i]');
            if (inp) {
                inp.focus();
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(inp, c);
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }, code).catch(() => {});
    },

    regionBlockedRx: /access|waitlist/i,
    accountRejectedRx: /information you provided|not able to create|aren't able to create/i,

    steps: [
        'openPage', 'claimEmail', 'submitEmail', 'waitOtp', 'fillOtp',
        'fillProfile', 'bindCard', 'redeemInvite', 'finalJudge',
    ],
};

module.exports = registerSite(adapter);

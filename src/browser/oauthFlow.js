/**
 * OAuth 授权流程（选号/账号冲突检测/授权页导航/登录授权）
 * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），
 * 方法体逐字迁移，仅 this. → service.，行为零变化。
 */
const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const path = require('path');

async function chooseExistingOAuthAccount(service, { phone = '', fullName = '', tag = '[OAuth]' } = {}) {
    const phoneDigits = service.normalizePhoneDigits(phone);
    const localDigits = phoneDigits.length > 6 ? phoneDigits.slice(-9) : phoneDigits;
    const nameText = service.normalizeComparableText(fullName);

    const result = await service.page.evaluate(({ phoneDigits, localDigits, nameText }) => {
        const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0
                && rect.height > 0
                && style.visibility !== 'hidden'
                && style.display !== 'none';
        };

        const digitsOnly = (text) => String(text || '').replace(/\D+/g, '');
        const normalized = (text) => String(text || '').trim().toLowerCase();
        const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, [tabindex]'));
        let best = null;

        for (const node of nodes) {
            if (!isVisible(node)) continue;
            const text = (node.innerText || node.textContent || '').trim();
            if (!text) continue;
            const textNorm = normalized(text);
            const digits = digitsOnly(text);

            let score = 0;
            if (phoneDigits && digits.includes(phoneDigits)) score += 100;
            if (localDigits && digits.includes(localDigits)) score += 80;
            if (nameText && textNorm.includes(nameText)) score += 60;
            if (textNorm.includes('choose account') || textNorm.includes('选择帐户') || textNorm.includes('选择账户')) score -= 10;
            if (text.length < 4) score -= 30;

            if (score <= 0) continue;

            if (!best || score > best.score) {
                best = {
                    score,
                    text: text.slice(0, 200),
                    rect: node.getBoundingClientRect().toJSON ? node.getBoundingClientRect().toJSON() : null,
                    x: node.getBoundingClientRect().left + node.getBoundingClientRect().width / 2,
                    y: node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2,
                };
            }
        }

        if (!best && nodes.length === 1) {
            const node = nodes[0];
            const text = (node.innerText || node.textContent || '').trim();
            if (isVisible(node) && text) {
                best = {
                    score: 1,
                    text: text.slice(0, 200),
                    x: node.getBoundingClientRect().left + node.getBoundingClientRect().width / 2,
                    y: node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2,
                };
            }
        }

        return best;
    }, { phoneDigits, localDigits, nameText });

    if (!result) {
        throw new Error('choose-an-account 页面未找到可点击的账号卡片');
    }

    console.log(`${tag} 选择已有账号: ${result.text}`);
    await service.page.mouse.click(result.x, result.y);
    await SLEEP(4000);
    await service.waitForCloudflare(30000);
    await SLEEP(2500);
}

function findPhoneConflictDetails(service, pageState = {}) {
    const url = String(pageState.url || '');
    const text = String(pageState.text || '');
    const lines = text
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);

    const patterns = [
        /手机号.{0,20}(已被绑定|已绑定|已注册|已被注册|已存在|已使用)/i,
        /该手机.{0,20}(已被绑定|已绑定|已注册|已存在)/i,
        /号码.{0,20}(已被绑定|已绑定|已注册|已存在|已使用)/i,
        /phone number.{0,40}(already (?:exists|registered|used|linked|associated|in use))/i,
        /mobile number.{0,40}(already (?:exists|registered|used|linked|associated|in use))/i,
        /this number.{0,40}(already (?:exists|registered|used|linked|associated|in use))/i,
        /already have an account/i,
        /account already exists/i,
    ];

    for (const line of lines) {
        if (patterns.some(pattern => pattern.test(line))) {
            return {
                matchedText: line.slice(0, 200),
                url,
            };
        }
    }

    return null;
}

async function throwPhoneConflictError(service, details, stage = '[Phone]') {
    const matchedText = String(details?.matchedText || '').trim();
    let currentUrl = String(details?.url || '');
    if (!currentUrl) {
        try {
            currentUrl = String(service.page?.url?.() || '');
        } catch (e) {
            currentUrl = '';
        }
    }
    console.error(`${stage} 检测到手机号已被占用或已绑定，结束当前轮重试`);
    console.error(`${stage} 页面: ${currentUrl}`);
    if (matchedText) {
        console.error(`${stage} 命中文案: ${matchedText}`);
    }
    await service.screenshot('phone-conflict.png').catch(() => {});
    const err = new Error(`当前手机号已存在账号或已被绑定: ${matchedText || currentUrl || 'unknown'}`);
    err.code = 'PHONE_ALREADY_REGISTERED';
    err.noRetryDelay = true;
    throw err;
}

async function assertNoPhoneConflict(service, stage = '[Phone]') {
    const pageState = await service.page.evaluate(() => ({
        text: (document.body?.innerText || '').slice(0, 4000),
        url: location.href,
    }));
    const conflict = service.findPhoneConflictDetails(pageState);
    if (conflict) {
        await service.throwPhoneConflictError(conflict, stage);
    }
}

async function navigateToOAuth(service, authUrl) {
    console.log('[Browser] 导航到目标页面...');
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            await service.page.goto(authUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 60000,
            });
            lastError = null;
            break;
        } catch (error) {
            lastError = error;
            const currentUrl = service.page?.url?.() || '';
            console.warn(`[Browser] OAuth 导航第 ${attempt} 次失败: ${error.message}`);
            if (currentUrl) {
                console.warn(`[Browser] OAuth 导航失败时页面: ${currentUrl.substring(0, 180)}`);
            }
            if (attempt >= 2) {
                throw error;
            }
            await SLEEP(3000);
        }
    }

    if (lastError) {
        throw lastError;
    }

    await service.waitForCloudflare();
    await SLEEP(5000);
    console.log('[Browser] OAuth 页面已加载');
}

async function openRegistrationEntry(service, authorizeUrl, createAccountUrl) {
    console.log('[Browser] 建立 OAuth 交易（经过登录页，不停留）...');
    await service.page.goto(authorizeUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
    });
    await service.waitForCloudflare(30000);
    await SLEEP(2500);

    console.log('[Browser] 直跳注册页 create-account...');
    await service.page.goto(createAccountUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
    });
    await service.waitForCloudflare(30000);
    await SLEEP(4000);

    const hasForm = await service.page.evaluate(() =>
        !!document.querySelector('input[type="email"], input[name="email"]')
    ).catch(() => false);
    if (!hasForm) {
        console.log('[Browser] 注册表单未渲染（交易可能未建立），回退停留在登录页，走「请注册」入口...');
        await service.page.goto(authorizeUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 60000,
        }).catch(() => {});
        await service.waitForCloudflare(30000).catch(() => {});
        await SLEEP(5000);
        return;
    }
    console.log('[Browser] 注册页（创建账户）已加载');
}

async function oauthLoginAndAuthorize(service, opts) {
    console.log('[Browser] 开始 OAuth 登录+授权...');
    const {
        phone,
        email,
        password,
        phoneCountry,
        redirectUri,
        onSmsNeeded,
        onEmailCodeNeeded,
        loginMethod = 'phone',
        preferEmailOtp = false,
        useOneTimeCodeLogin = false,
        stopAfterEmailBound = false,
        isNewEmailRegistration = false,
        authorizeUrl = '',
    } = opts;
    const resolvedPhoneCountry = service.getPhoneCountry(phoneCountry);
    const shouldPreferEmailOtp = !!(preferEmailOtp || useOneTimeCodeLogin);
    const redirectBase = new URL(redirectUri);
    let lastHandledUrl = '';
    let emailBound = false;
    let signupEntryClicked = false;   // 注册入口只点一次，防止登录页/注册页来回弹跳
    let authorizeFallbackDone = false; // 补跳授权页只执行一次

    // 监听 request 事件，捕获 localhost 回调 URL
    let capturedCallbackUrl = null;
    service.page.on('request', (req) => {
        const reqUrl = req.url();
        try {
            const u = new URL(reqUrl);
            if (u.hostname === redirectBase.hostname && u.port === redirectBase.port
                && u.pathname === redirectBase.pathname
                && (u.searchParams.has('code') || u.searchParams.has('error'))) {
                capturedCallbackUrl = reqUrl;
                console.log(`[OAuth] 捕获到回调 URL: ${reqUrl.substring(0, 80)}...`);
            }
        } catch (e) {}
    });

    // 先等页面渲染
    await SLEEP(5000);

    for (let round = 0; round < 30; round++) {
        await SLEEP(3000);

        let url, pageInfo;
        try {
            url = service.page.url();
            pageInfo = await service.page.evaluate(() => ({
                text: (document.body?.innerText || '').substring(0, 500),
                btns: Array.from(document.querySelectorAll('button')).map(b => b.innerText.trim()).filter(t => t),
                inputs: Array.from(document.querySelectorAll('input:not([type="hidden"])')).map(i => ({
                    type: i.type, name: i.name, placeholder: i.placeholder,
                })),
                url: location.href,
            }));
            url = pageInfo.url;
        } catch (e) {
            console.log(`[OAuth] Round ${round}: 页面上下文变化...`);
            lastHandledUrl = '';
            continue;
        }

        // 检查通过 request 事件捕获的回调 URL
        if (capturedCallbackUrl) {
            console.log('[OAuth] 检测到 localhost 回调！');
            return capturedCallbackUrl;
        }

        // 也检查当前 URL（备用）
        try {
            const current = new URL(url);
            if (current.hostname === redirectBase.hostname
                && current.port === redirectBase.port
                && current.pathname === redirectBase.pathname
                && (current.searchParams.has('code') || current.searchParams.has('error'))) {
                console.log('[OAuth] 检测到 localhost 回调（URL 匹配）！');
                return url;
            }
        } catch (e) {}

        // chrome-error 页面说明跳转到了 localhost 但连接失败，回调已在 request 事件中捕获
        if (url.includes('chrome-error')) {
            if (capturedCallbackUrl) return capturedCallbackUrl;
            // 等一下可能 request 事件还没触发
            await SLEEP(2000);
            if (capturedCallbackUrl) return capturedCallbackUrl;
        }

        // 0.3 纯邮箱注册流撞上「登录密码页」（/log-in/password）＝ create-account 输完邮箱
        //     被重定向来要密码——该邮箱早已注册过 OpenAI 账号（域名邮箱库存里混着的烧毁号，
        //     见 2026-10-23 实跑：stevenw173 未标记 sold 被再次分配）。必须立即上抛标记无效，
        //     不能拿随机生成的密码反复试错空转（那会在密码错误页死循环到超时）。
        //     仅对纯邮箱注册流生效：手机注册+邮箱密码登录的合法流程也会走该页且密码是正确的。
        if (loginMethod === 'email' && isNewEmailRegistration && /\/log-in\/password/.test(url)) {
            console.log(`[OAuth] Round ${round}: 注册流被重定向到登录密码页，该邮箱已注册过账号，标记无效换号`);
            await service.screenshot('email-already-registered.png').catch(() => {});
            const burnedError = new Error('该邮箱已注册过 OpenAI 账号（注册流被重定向到登录密码页），需更换邮箱');
            burnedError.code = 'EMAIL_ALREADY_IN_USE';
            throw burnedError;
        }

        // 0. 错误页面检测（「糟糕，出错了！」/ 「重试」）— URL 可能不变，需优先检测
        // 0a. 邮箱已被其他账号关联（email_already_in_use）：点「重试」只会回到验证码页、
        //     用同一个旧验证码反复提交形成死循环。必须立即上抛，由 phase2 标记该邮箱无效并换号。
        if (/email_already_in_use|已有关联账户|该邮箱地址已有|already\s+(?:associated|linked|registered|exists|in\s+use)/i.test(pageInfo.text)) {
            console.log(`[OAuth] Round ${round}: 检测到邮箱已被关联（email_already_in_use），立即上抛以更换邮箱`);
            await service.screenshot('email-already-in-use.png').catch(() => {});
            const inUseError = new Error('该邮箱地址已有关联账户（email_already_in_use），需更换邮箱');
            inUseError.code = 'EMAIL_ALREADY_IN_USE';
            throw inUseError;
        }
        if (pageInfo.text.includes('出错了') || pageInfo.text.includes('went wrong')
            || pageInfo.text.includes('missing_email') || pageInfo.text.includes('error')) {
            const hasRetry = pageInfo.btns.some(b => b.includes('重试') || b.includes('Retry') || b.includes('Try again'));
            console.log(`[OAuth] Round ${round}: 检测到错误页面: ${pageInfo.text.substring(0, 150)}`);
            if (hasRetry) {
                console.log('[OAuth] 点击「重试」...');
                try { await service.clickButtonByText('重试', 5000); } catch (e) {
                    try { await service.clickButtonByText('Retry', 3000); } catch (e2) {}
                }
                await SLEEP(5000);
                await service.waitForCloudflare(30000);
                await SLEEP(3000);
                lastHandledUrl = ''; // 重置，允许重新匹配
                continue;
            }
        }

        // 注意：不能只看文字含「验证码」——登录页/密码页也有「使用一次性验证码登录」按钮，
        // 曾因此误判进「验证码错误→重发」死循环。加两条排除：有密码输入框的一律不是验证码页；
        // URL 是 log-in/password 的已由上面的 0.3 优先上抛。
        const isEmailVerificationPage = url.includes('email-verification') || url.includes('verify-email')
            || (loginMethod === 'email'
                && !pageInfo.inputs.some(i => i.type === 'password')
                && (/code|verification|验证码|收件箱|查看您的邮箱|check your email/i.test(pageInfo.text))
                && pageInfo.inputs.some(i => i.name !== 'phoneNumberInput' && i.id !== 'mobile-auth-phone' && (i.type === 'text' || i.type === 'tel' || i.type === 'number')));
        const hasWrongEmailCode = isEmailVerificationPage
            && /代码不正确|验证码不正确|不正确|incorrect|invalid|wrong/i.test(pageInfo.text);
        if (hasWrongEmailCode) {
            console.log('[OAuth] 检测到邮箱验证码错误，清空输入并重新发送验证码...');
            await service.clearEmailCodeInput();
            try {
                await service.clickResendEmailButton();
            } catch (error) {
                console.log(`[OAuth] 重新发送邮箱验证码失败，继续轮询: ${error.message}`);
            }
            lastHandledUrl = '';
            await SLEEP(3000);
        }

        if (url === lastHandledUrl) {
            console.log(`[OAuth] Round ${round}: 页面未变化...`);
            continue;
        }

        console.log(`[OAuth] Round ${round}: ${url.substring(0, 70)}`);
        console.log(`[OAuth]   按钮: ${pageInfo.btns.slice(0, 8).join(', ')}`);

        // 走错路径防御：OAuth 流程不应进入 Google/Apple/Microsoft 等第三方登录页
        if (/accounts\.google\.com|appleid\.apple\.com|login\.live\.com|login\.microsoftonline\.com|github\.com|facebook\.com/i.test(url)) {
            await service.screenshot('oauth-wrong-path.png').catch(() => {});
            console.error(`[OAuth] 流程进入第三方登录页（${url.substring(0, 100)}），判定走错路径`);
            const wrongPathErr = new Error('OAuth 流程走错路径，进入了第三方登录页');
            wrongPathErr.code = 'OAUTH_WRONG_PATH';
            throw wrongPathErr;
        }

        // 0.6 注册完成但离开了认证域：create-account 直开时若 OAuth 参数未被服务端保留，
        //     注册流水走完会落到 chatgpt.com 等站外页面，永远等不到 localhost 回调。
        //     此时用已建立的会话补跳一次授权页（无 prompt=login），直通 consent 收尾。
        if (!authorizeFallbackDone && !capturedCallbackUrl && authorizeUrl
            && url && !url.includes('auth.openai.com') && !url.includes('localhost')
            && !url.includes('chrome-error') && !url.startsWith('about:')) {
            authorizeFallbackDone = true;
            console.log(`[OAuth] 注册流程已离开认证域（${url.substring(0, 70)}），补跳授权页以换取回调...`);
            await service.screenshot('oauth-authorize-fallback.png').catch(() => {});
            try {
                await service.page.goto(authorizeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
            } catch (navErr) {
                console.warn(`[OAuth] 补跳授权页失败: ${navErr.message}`);
            }
            await service.waitForCloudflare(30000);
            await SLEEP(5000);
            lastHandledUrl = '';
            continue;
        }

        // 0.5 登录页直通注册流：新邮箱无需先走「登录尝试」，检测「还没有账户？请注册」入口直接点
        //    （已在注册页上不触发，避免误点页面自身的「创建账户」字样；整个流程只点一次）
        if (loginMethod === 'email' && !signupEntryClicked && !url.includes('create-account')) {
            const signupEntry = await service.page.evaluate(() => {
                const nodes = document.querySelectorAll('a, button, [role="button"], [role="link"], div, span, p');
                for (const node of nodes) {
                    // div/span/p 只认叶子节点：容器节点会拎着一整段 Footer 文本
                    // （如「继续/还没有账户？请注册/或/使用一次性验证码登录」仅 26 字符）通过长度检查，
                    // 点到毫无反应的容器上，白跑一轮（2026-10-23 实跑踩中）
                    if (['DIV', 'SPAN', 'P'].includes(node.tagName) && node.children.length > 0) continue;
                    const text = (node.innerText || node.textContent || '').trim();
                    if (!text || text.length > 20) continue;
                    if (/还没有账户|还没有账号|请注册|去注册|创建账户|创建账号|sign\s*up|create account/i.test(text)) {
                        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
                            node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                        });
                        return text;
                    }
                }
                return null;
            });
            if (signupEntry) {
                signupEntryClicked = true;
                console.log(`[OAuth] 检测到注册入口「${signupEntry}」，直接进入注册流...`);
                await SLEEP(3000);
                await service.waitForCloudflare(30000);
                await SLEEP(2000);
                lastHandledUrl = '';
                continue;
            }
        }

        // 1. 登录/注册选择页 - 根据配置选择登录方式
        const phoneLoginTexts = ['使用电话号码继续', '继续使用手机登录', '手机登录', 'Continue with phone number', 'Continue with phone'];
        const hasPhoneLogin = pageInfo.btns.some(b => phoneLoginTexts.some(text => b.includes(text)));
        const hasEmailLogin = pageInfo.btns.some(b => b.includes('电子邮件地址登录') || b.includes('邮箱登录') || b.includes('email'));
        if (loginMethod === 'email' && hasEmailLogin) {
            console.log('[OAuth] 点击「继续使用电子邮件地址登录」...');
            try {
                await service.clickButtonByText('电子邮件地址登录');
            } catch (e) {
                try { await service.clickButtonByText('邮箱登录', 3000); } catch (e2) {
                    await service.clickButtonByText('email');
                }
            }
            await SLEEP(3000);
            lastHandledUrl = url;
            continue;
        }
        if (loginMethod !== 'email' && hasPhoneLogin) {
            console.log('[OAuth] 点击「继续使用手机登录」...');
            await service.clickButtonByText(phoneLoginTexts);
            await SLEEP(3000);
            lastHandledUrl = url;
            continue;
        }

        const isChooseAccountPage =
            url.includes('/choose-an-account')
            || pageInfo.text.includes('选择帐户')
            || pageInfo.text.includes('选择账户')
            || pageInfo.text.toLowerCase().includes('choose an account');

        if (isChooseAccountPage) {
            console.log('[OAuth] 检测到 choose-an-account 页面...');
            await service.chooseExistingOAuthAccount({
                phone,
                fullName: opts.fullName || '',
                tag: '[OAuth]',
            });
            lastHandledUrl = '';
            continue;
        }

        // 1.5 邮箱输入页
        const hasEmailForm = pageInfo.inputs.some(i =>
            i.type === 'email' || i.name === 'email' || i.name === 'username' || i.name === 'identifier'
        );
        if (loginMethod === 'email' && hasEmailForm) {
            console.log(`[OAuth] 检测到邮箱输入页，输入: ${email}`);
            const emailInput = await service.page.$('input[type="email"]')
                || await service.page.$('input[name="email"]')
                || await service.page.$('input[name="username"]')
                || await service.page.$('input[name="identifier"]')
                || await service.page.$('input[type="text"]');

            if (emailInput) {
                await emailInput.click({ clickCount: 3 });
                service.logInput('oauth.email', email, '[OAuth]');
                await service.page.keyboard.type(email, { delay: 30 });
            }
            await SLEEP(500);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next']);
            await SLEEP(3000);
            await service.waitForCloudflare(30000);
            await SLEEP(3000);
            lastHandledUrl = url;
            continue;
        }

        // 2. 手机号输入页（检测方式：有国家选择器按钮 或 phoneNumberInput）
        const hasPhoneForm = pageInfo.inputs.some(i => i.name === 'phoneNumberInput' || i.type === 'tel');

        if (hasPhoneForm) {
            // 纯邮箱模式没有手机号可用：撞上 add-phone 风控墙时干净失败换号，
            // 而不是在下面 phone.replace 处抛 TypeError 崩溃
            if (!phone) {
                console.log('[OAuth] 纯邮箱模式下遇到手机号输入页（add-phone 风控墙），本轮失败');
                await service.screenshot('pure-email-phone-wall.png').catch(() => {});
                const phoneWallError = new Error('纯邮箱注册遇到手机验证页（add-phone 风控），本轮失败');
                phoneWallError.code = 'PURE_EMAIL_PHONE_REQUIRED';
                throw phoneWallError;
            }
            console.log('[OAuth] 检测到手机号输入页...');

            // 尝试选国家（方法1: select，方法2: 按钮）
            try {
                await service.selectCountry(
                    resolvedPhoneCountry.dialCode,
                    resolvedPhoneCountry.name,
                    resolvedPhoneCountry.isoCode
                );
            } catch (e) {}

            // 找到手机号输入框
            const input = await service.page.$('input[name="phoneNumberInput"]')
                || await service.page.$('input[type="tel"]');

            if (input) {
                // 检查当前国家代码是否正确
                const currentCountry = await service.page.evaluate(() => {
                    for (const b of document.querySelectorAll('button, select')) {
                        const t = b.textContent || b.innerText || '';
                        const match = t.match(/\+(\d+)/);
                        if (match) return match[1];
                    }
                    return '';
                });

                await input.click({ clickCount: 3 });

                if (resolvedPhoneCountry.dialCode && currentCountry === resolvedPhoneCountry.dialCode) {
                    // 国家正确，只输入本地号码
                    const localNumber = service.getLocalPhoneNumber(phone, resolvedPhoneCountry);
                    service.logInput('oauth.phone.local_number', localNumber, '[OAuth]');
                    await input.type(localNumber, { delay: 50 });
                    console.log(`[OAuth] 输入本地号码: ${localNumber} (国家 +${resolvedPhoneCountry.dialCode})`);
                } else {
                    // 国家不对，输入完整号码（去掉 + 号）
                    const fullNumber = phone.replace(/^\+/, '');
                    service.logInput('oauth.phone.full_number', fullNumber, '[OAuth]');
                    await input.type(fullNumber, { delay: 50 });
                    console.log(`[OAuth] 输入完整号码: ${fullNumber} (国家显示 +${currentCountry})`);
                }
            }
            await SLEEP(500);
            await service.screenshot('oauth-phone.png');

            // 真实鼠标点击「继续」按钮（避免合成事件不触发提交，也避免误点第三方入口）
            await service.clickRealSubmitButton(['继续', 'Continue', '使用电话号码继续']);
            await SLEEP(3000);
            await service.waitForCloudflare(30000);
            await SLEEP(5000);
            lastHandledUrl = url; // 标记已处理，避免重复
            continue;
        }

        // 3. 密码页（仅限 OpenAI 认证域；避免在 Google 等第三方页面误填密码）
        
        if (url.includes('auth.openai.com') && (pageInfo.inputs.some(i => i.type === 'password') || url.includes('password'))) {
            // 纯邮箱注册流：新邮箱验证码后出现「创建密码」页
            if (loginMethod === 'email' && /创建密码|create password|set (up )?a? ?password/i.test(pageInfo.text)) {
                console.log('[OAuth] 检测到「创建密码」页（新账号注册流），填写注册密码...');
            }
            if (loginMethod === 'email' && shouldPreferEmailOtp) {
                const switchedToOtp = await service.page.evaluate(() => {
                    const candidates = [
                        '使用一次性验证码登录',
                        '一次性验证码登录',
                        '一次性验证码',
                        'one-time code',
                        'one time code',
                        'email code',
                        'send code',
                        'use code',
                        'magic code',
                        'try another way',
                        'verification code',
                    ];
                    const nodes = document.querySelectorAll('button, a, [role="button"]');
                    for (const node of nodes) {
                        const text = (node.innerText || node.textContent || '').trim().toLowerCase();
                        if (!text) continue;
                        if (candidates.some(c => text.includes(c))) {
                            ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
                                node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                            });
                            return true;
                        }
                    }
                    return false;
                });

                if (switchedToOtp) {
                    console.log('[OAuth] switched to one-time code login');
                    await SLEEP(4000);
                    await service.waitForCloudflare(30000);
                    await SLEEP(2000);
                    lastHandledUrl = url;
                    continue;
                }

                // 已要求走一次性验证码登录时，不再回退输入密码
                throw new Error('已启用一次性验证码登录，但当前页面未找到「使用一次性验证码登录」入口');
            }

            if (!password) {
                throw new Error('password page shown but password is empty');
            }

            console.log('[OAuth] 检测到密码页，准备输入密码并继续...');
            await service.fillPasswordInput('input[type="password"]', password, 'oauth.password', '[OAuth]');
            await SLEEP(500);
            // 先尝试回车提交（OpenAI 登录页通常支持）
            await service.page.keyboard.press('Enter').catch(() => {});
            await SLEEP(1000);

            // 再用真实鼠标点击可见的提交按钮（避免仅 dispatchEvent 未触发）
            const submitBtnPos = await service.page.evaluate(() => {
                const preferredTexts = ['继续', 'Continue', 'Next', 'Verify', 'Submit'];
                const submitButtons = Array.from(document.querySelectorAll('button[type="submit"], button'));

                for (const b of submitButtons) {
                    const text = (b.innerText || '').trim();
                    if (!preferredTexts.some(t => text === t || text.includes(t))) continue;
                    if (b.disabled) continue;
                    const rect = b.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) continue;
                    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, text };
                }

                for (const b of submitButtons) {
                    if (b.disabled) continue;
                    const rect = b.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) continue;
                    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, text: (b.innerText || '').trim() || 'submit' };
                }

                return null;
            });

            if (submitBtnPos) {
                console.log(`[OAuth] 点击密码页按钮: ${submitBtnPos.text}`);
                await service.page.mouse.click(submitBtnPos.x, submitBtnPos.y);
            } else {
                await service.clickSubmitButton();
            }
            await SLEEP(5000);
            await service.waitForCloudflare(30000);
            await SLEEP(3000);
            await service.detectCredentialError('[OAuth]');
            lastHandledUrl = url;
            continue;
        }

        // 3.5 about-you 页面：填写个人信息并继续
        if (url.includes('about-you') || url.includes('about_you')) {
            console.log('[OAuth] 检测到 about-you 页面...');
            await service.fillAboutYouAndSubmit(
                opts.fullName || opts.phone,
                opts.age || 30,
                opts.birthDate,
                '[OAuth]'
            );
            await service.screenshot('oauth-about-you-filled.png');
            lastHandledUrl = url;
            continue;
        }

        // 3.6 添加邮箱页 (add-email)
        if (url.includes('add-email') || url.includes('add_email')) {
            // 仅手机号模式（未提供 email）却被要求强制绑定邮箱：无法继续，明确失败而不是输入 undefined 卡死
            if (!email) {
                console.log('[OAuth] 进入 add-email 页面但当前流程未提供邮箱（仅手机号模式被要求强制绑邮箱）');
                await service.screenshot('phone-only-requires-email.png').catch(() => {});
                const requireEmailError = new Error('当前账号被 OpenAI 要求先绑定邮箱才能授权，仅手机号模式无法继续（EMAIL_BINDING_REQUIRED）');
                requireEmailError.code = 'EMAIL_BINDING_REQUIRED';
                throw requireEmailError;
            }
            console.log(`[OAuth] 检测到邮箱绑定页面，输入: ${email}`);
            const emailInput = await service.page.$('input[type="email"]')
                || await service.page.$('input[name="email"]')
                || await service.page.$('input[type="text"]');
            if (emailInput) {
                await emailInput.click({ clickCount: 3 });
                service.logInput('oauth.bind_email', email, '[OAuth]');
                await service.page.keyboard.type(email, { delay: 30 });
            }
            await SLEEP(500);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next', '添加', 'Add']);
            await SLEEP(5000);
            await service.waitForCloudflare(30000);
            await SLEEP(3000);
            emailBound = true;
            lastHandledUrl = url;
            continue;
        }

        // 4a. 邮箱验证码页（email-verification）
        
        if (isEmailVerificationPage) {
            console.log('[OAuth] 检测到邮箱验证码页面，准备读取并填写验证码...');
            if (onEmailCodeNeeded) {
                const code = await onEmailCodeNeeded({
                    resendEmail: async () => {
                        await service.clickResendEmailButton();
                    },
                });
                if (code) {
                    await service.enterSmsCode(code);
                    await service.screenshot('after-email-code.png');
                    emailBound = true;
                    lastHandledUrl = url;
                    continue;
                }
            }
        }

        // 4c. 当已完成邮箱绑定且配置要求提前结束时，直接返回
        if (stopAfterEmailBound && emailBound) {
            const atConsentPage = url.includes('/consent') || pageInfo.btns.some(b => b === '继续' || b === 'Continue');
            const leftEmailBindingPage = !url.includes('add-email') && !url.includes('add_email') && !url.includes('email-verification');
            if (atConsentPage || leftEmailBindingPage) {
                console.log('[OAuth] 邮箱绑定流程已完成，按配置提前返回');
                return 'EMAIL_BOUND';
            }
        }

        // 4b. SMS 验证码页（contact-verification）
        
        if (url.includes('contact-verification')) {
            console.log('[OAuth] 需要 SMS 验证码...');
            if (onSmsNeeded) {
                const code = await onSmsNeeded();
                if (code) {
                    await service.enterSmsCode(code);
                    lastHandledUrl = url;
                    continue;
                }
            }
        }

        // 5. 授权确认页 - 真实鼠标点击授权/允许按钮（精确匹配，避免 Google/Apple 等）
        //    合成 dispatchEvent 在 React 授权按钮上可能不触发提交，统一改为坐标级真实点击
        const consentBtn = await service.page.evaluate(() => {
            const skipWords = ['Google', 'Apple', 'Microsoft', '邮件', '邮箱', '手机', 'email', 'phone'];
            for (const b of document.querySelectorAll('button')) {
                const text = (b.innerText || '').trim();
                if (!text) continue;
                if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
                // 只点击短文本按钮（授权/允许/继续），排除包含第三方登录关键词的
                const rect = b.getBoundingClientRect();
                const visible = rect.width > 0 && rect.height > 0;
                if (text.length <= 10 && visible && !skipWords.some(w => text.includes(w))) {
                    if (['Allow', '授权', '允许', '同意', 'Continue', '继续'].some(t => text.includes(t))) {
                        b.scrollIntoView({ block: 'center', inline: 'center' });
                        const r = b.getBoundingClientRect();
                        return { text, x: r.x + r.width / 2, y: r.y + r.height / 2 };
                    }
                }
            }
            return null;
        });
        if (consentBtn) {
            console.log(`[OAuth] 真实鼠标点击授权按钮:「${consentBtn.text}」`);
            await service.page.mouse.click(consentBtn.x, consentBtn.y);
            lastHandledUrl = url;
        }

        // 每5轮截图诊断
        if (round % 5 === 4) {
            await service.screenshot(`oauth-round${round}.png`);
            // 打印页面文字帮助诊断
            console.log(`[OAuth] 页面文字: ${pageInfo.text.substring(0, 150)}`);
        }
    }

    throw new Error('OAuth 登录+授权超时');
}

module.exports = {
    chooseExistingOAuthAccount,
    findPhoneConflictDetails,
    throwPhoneConflictError,
    assertNoPhoneConflict,
    navigateToOAuth,
    openRegistrationEntry,
    oauthLoginAndAuthorize,
};

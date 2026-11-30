/**
 * OpenAI 注册业务流程（导航/国家选择/手机号/验证码/资料/提交/登录补全）
 * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），
 * 方法体逐字迁移，仅 this. → service.，行为零变化。
 */
const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const path = require('path');
const { logInputValue } = require('../runLogger');

async function clearChatGptSession(service, ) {
    const authCookieDomains = [
        'chatgpt.com',
        '.chatgpt.com',
        'chat.openai.com',
        '.chat.openai.com',
        'auth.openai.com',
        '.auth.openai.com',
        'openai.com',
        '.openai.com',
    ];
    const storageOrigins = [
        'https://chatgpt.com',
        'https://chat.openai.com',
        'https://auth.openai.com',
        'https://openai.com',
    ];
    const preserveCookieNames = new Set([
        'cf_clearance',
        '__cf_bm',
        '_cfuvid',
    ]);

    try {
        const client = await service.page.target().createCDPSession();
        const allCookies = (await client.send('Network.getAllCookies')).cookies || [];
        const authCookies = allCookies.filter((cookie) => (
            authCookieDomains.includes(cookie.domain)
            && !preserveCookieNames.has(cookie.name)
            && !cookie.name.toLowerCase().startsWith('cf_')
            && !cookie.name.toLowerCase().startsWith('__cf')
        ));

        for (const cookie of authCookies) {
            await client.send('Network.deleteCookies', {
                name: cookie.name,
                domain: cookie.domain,
                path: cookie.path || '/',
            }).catch(() => {});
        }

        const storageTypes = 'appcache,cache_storage,indexeddb,local_storage,service_workers,websql';
        for (const origin of storageOrigins) {
            await client.send('Storage.clearDataForOrigin', {
                origin,
                storageTypes,
            }).catch(() => {});
        }

        await client.detach().catch(() => {});
        console.log(`[Browser] 已清理 ChatGPT/OpenAI 登录态 cookie ${authCookies.length} 个`);
    } catch (error) {
        console.warn(`[Browser] 清理 ChatGPT/OpenAI 登录态失败: ${error.message}`);
    }
}

function logInput(service, field, value, context = '') {
    logInputValue(field, value, context);
}

async function fillPasswordElement(service, input, password, logField, logTag) {
    await input.click({ clickCount: 3 }).catch(() => {});
    await SLEEP(150);

    try {
        const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
        await service.page.keyboard.down(mod);
        await service.page.keyboard.press('A');
        await service.page.keyboard.up(mod);
        await SLEEP(100);
    } catch (e) {}

    await service.page.keyboard.press('Backspace').catch(() => {});
    await service.page.keyboard.press('Delete').catch(() => {});

    await service.page.evaluate((el) => {
        if (!el) return;
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, input).catch(() => {});

    service.logInput(logField, password, logTag);
    await input.type(password, { delay: 30 });

    await service.page.evaluate((el, expected) => {
        if (!el) return false;
        return el.value === expected;
    }, input, password).catch(() => false);

    await SLEEP(300);
    return input;
}

async function fillPasswordInput(service, selector, password, logField, logTag) {
    const input = await service.page.$(selector);
    if (!input) {
        throw new Error(`未找到密码输入框: ${selector}`);
    }
    return service.fillPasswordElement(input, password, logField, logTag);
}

async function detectCredentialError(service, tag = '[OAuth]') {
    const result = await service.page.evaluate(() => {
        const text = document.body?.innerText || '';
        const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
        const patterns = [
            /incorrect phone number or password/i,
            /incorrect email or password/i,
            /wrong password/i,
            /手机号或密码错误/i,
            /邮箱或密码错误/i,
            /密码错误/i,
        ];
        const matched = lines.find(line => patterns.some(pattern => pattern.test(line)));
        return matched || '';
    }).catch(() => '');

    if (result) {
        console.error(`${tag} 检测到登录失败文案: ${result}`);
        await service.screenshot('oauth-password-error.png').catch(() => {});
        const err = new Error(`登录失败: ${result}`);
        err.code = 'OAUTH_INVALID_CREDENTIALS';
        err.noRetryDelay = true;
        throw err;
    }
}

async function checkVisibleCheckboxes(service, tag = '[Checkbox]') {
    const checkedCount = await service.page.evaluate(() => {
        const isVisible = (el) => {
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0
                && rect.height > 0
                && style.visibility !== 'hidden'
                && style.display !== 'none';
        };

        let count = 0;

        for (const input of document.querySelectorAll('input[type="checkbox"]')) {
            if (input.disabled || input.checked || !isVisible(input)) continue;

            const target =
                input.closest('label') ||
                (input.id ? document.querySelector(`label[for="${input.id}"]`) : null) ||
                input;

            ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
                target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
            });

            if (!input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
            }
            count++;
        }

        for (const box of document.querySelectorAll('[role="checkbox"]')) {
            if (!isVisible(box)) continue;
            const checked = String(box.getAttribute('aria-checked') || '').toLowerCase();
            if (checked === 'true') continue;

            ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
                box.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
            });
            count++;
        }

        return count;
    });

    if (checkedCount > 0) {
        console.log(`${tag} 已勾选 checkbox: ${checkedCount}`);
        await SLEEP(800);
    }
}

async function fillAboutYouAndSubmit(service, fullName, age, birthDate, tag = '[AboutYou]') {
    await SLEEP(2000);

    // 填写全名
    const nameInput = await service.page.$('input[name="name"]');
    if (nameInput) {
        await nameInput.click({ clickCount: 3 });
        service.logInput('about_you.full_name', fullName, tag);
        await service.page.keyboard.type(fullName, { delay: 30 });
        console.log(`${tag} 已填写全名: ${fullName}`);
    }

    // 优先：新版 age 数字输入框
    const ageInput = await service.page.$('input[name="age"]');
    if (ageInput) {
        // 先清空，再用 Puppeteer ElementHandle.type 输入（触发完整键盘事件链）
        await ageInput.click({ clickCount: 3 });
        await ageInput.press('Backspace');
        service.logInput('about_you.age', String(age), tag);
        await ageInput.type(String(age), { delay: 50 });
        // 再用 nativeSetter 确保 React state 同步
        await service.page.evaluate((ageVal) => {
            const inp = document.querySelector('input[name="age"]');
            if (!inp) return;
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            nativeSetter.call(inp, ageVal);
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
        }, String(age));
        console.log(`${tag} 已填写年龄: ${age}`);
    } else {
        // 兜底：旧版 spinbutton 日期选择器
        const parts = (birthDate || '1990-05-15').split('-');
        const spinbuttons = await service.page.$$('[role="spinbutton"]');
        const sbValues = [];
        for (const sb of spinbuttons) {
            const label = await sb.evaluate(el => el.getAttribute('aria-label') || '');
            if (label.includes('年') || label.includes('year')) sbValues.push({ sb, val: parts[0], label: '年' });
            else if (label.includes('月') || label.includes('month')) sbValues.push({ sb, val: parts[1], label: '月' });
            else if (label.includes('日') || label.includes('day')) sbValues.push({ sb, val: parts[2], label: '日' });
        }
        if (sbValues.length > 0) {
            for (const { sb, val, label } of sbValues) {
                await sb.click();
                await SLEEP(300);
                service.logInput(`about_you.birth_${label}`, val, tag);
                await service.page.keyboard.type(val, { delay: 80 });
                console.log(`${tag}   ${label}: 输入 ${val}`);
                await SLEEP(300);
            }
        } else {
            console.log(`${tag} 未找到年龄或生日输入框`);
        }
    }

    // 失焦
    await service.page.click('body');
    await SLEEP(1000);

    // 某些 about-you 页面需要先勾选同意类 checkbox，按钮才会变为可点
    await service.checkVisibleCheckboxes(tag);

    // 原生鼠标点击提交按钮
    const btnPos = await service.page.evaluate(() => {
        for (const b of document.querySelectorAll('button[type="submit"], button')) {
            const text = b.innerText.trim();
            if (text === '继续' || text === 'Continue' || text.includes('完成')) {
                const rect = b.getBoundingClientRect();
                return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, text };
            }
        }
        return null;
    });
    if (btnPos) {
        console.log(`${tag} 点击「${btnPos.text}」...`);
        await service.page.mouse.click(btnPos.x, btnPos.y);
    } else {
        await service.clickSubmitButton();
    }

    await SLEEP(5000);
    await service.waitForCloudflare(60000);
    await SLEEP(3000);
}

async function navigateToSignup(service, ) {
    if (service.browserOptions.clearChatGptSession) {
        await service.clearChatGptSession();
    }

    console.log('[Browser] 导航到 chatgpt.com...');
    await service.safeGoto('https://chatgpt.com');

    await service.waitForCloudflare();

    // 等待页面完全渲染（兼容中英文首页文案）
    console.log('[Browser] 等待页面渲染...');
    await service.waitForButtonByText(['免费注册', 'Sign up for free', 'Sign up'], 30000);
    // 额外等待确保 React 事件处理器已绑定
    await SLEEP(5000);

    const signupTexts = ['免费注册', 'Sign up for free', 'Sign up'];
    const modalTexts = ['登录或注册', 'Log in or sign up'];
    let modalReady = false;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        console.log(`[Browser] 点击「免费注册」... (${attempt}/3)`);
        await service.clickButtonByText(signupTexts, 12000);

        // 等待弹窗出现（兼容中英文弹窗文案）
        console.log('[Browser] 等待注册弹窗...');
        try {
            await service.waitForTextOnPage(modalTexts, 30000);
            modalReady = true;
            break;
        } catch (error) {
            console.warn(`[Browser] 注册弹窗未出现，第 ${attempt} 次等待超时`);
            await SLEEP(2500);
        }
    }

    if (!modalReady) {
        throw new Error('等待注册弹窗超时：点击「免费注册」后未出现登录/注册弹窗');
    }
    await SLEEP(1000);

    console.log('[Browser] 点击「继续使用手机登录」...');
    await service.clickButtonByText([
        '使用电话号码继续',
        '继续使用手机登录',
        '手机登录',
        'Continue with phone number',
        'Continue with phone',
    ], 10000);

    // 等待手机号输入框出现（新版弹窗为 input#mobile-auth-phone，旧版为 input[name="phoneNumberInput"]）
    console.log('[Browser] 等待手机号输入框...');
    await service.waitFor('input[name="phoneNumberInput"], input#mobile-auth-phone, input[type="tel"]', 15000);
    console.log('[Browser] 手机号输入页面已就绪');
}

async function findCountrySelectRef(service, ) {
    const selector = await service.page.evaluate(() => {
        const isCountrySelect = (s) => {
            const label = String(s.getAttribute('aria-label') || '');
            if (/国家|地区|手机|电话|phone|country|region/i.test(label)) return true;
            const opts = Array.from(s.options || []);
            return opts.some(o => /\(\+\d+\)/.test(o.text || ''));
        };
        const all = Array.from(document.querySelectorAll('select'));
        const found = all.find(s => s.id === 'mobile-auth-phone-country')
            || all.find(isCountrySelect)
            || all[0]
            || null;
        if (!found) return 'select';
        if (found.id) return `select#${CSS.escape(found.id)}`;
        if (found.name) return `select[name="${CSS.escape(found.name)}"]`;
        return 'select';
    });
    return selector || 'select';
}

async function selectCountry(service, dialCode, countryHint = '', countryIso = '') {
    console.log(`[Browser] 选择国家代码 +${dialCode}...`);
    // 记录国家选择，供 phone_account_conflict 清 cookie 后重新进入注册流程时复用
    service.lastPhoneCountry = { dialCode, name: countryHint, isoCode: countryIso };

    // 定位真正的国家 <select>（页面上可能存在外观/语言等其他隐藏 select）
    const countrySelectRef = await service.findCountrySelectRef();

    // 检查是否已经显示了正确的国家（按钮式或 select 式）
    const alreadyCorrect = await service.page.evaluate((selRef, code) => {
        // 检查按钮
        for (const b of document.querySelectorAll('button')) {
            const text = b.innerText.trim();
            if (text.includes(`+${code}`) || text.includes(`(${code})`)) {
                return text;
            }
        }
        // 检查 select
        const select = document.querySelector(selRef);
        if (select) {
            const selectedOpt = select.options[select.selectedIndex];
            if (selectedOpt && (selectedOpt.text.includes(`(${code})`) || selectedOpt.text.includes(`+${code}`))) {
                return selectedOpt.text;
            }
        }
        return null;
    }, countrySelectRef, dialCode);

    if (alreadyCorrect) {
        console.log(`[Browser] 国家已是: ${alreadyCorrect}`);
        return;
    }

    // 检测页面类型：React Aria Select（按钮 + 隐藏 select）vs 标准 select
    const pageType = await service.page.evaluate((selRef) => {
        const hasCountryButton = Array.from(document.querySelectorAll('button')).some(
            b => b.getAttribute('aria-haspopup') === 'listbox' && /\+\d/.test(b.innerText)
        );
        const hasSelect = !!document.querySelector(selRef);
        if (hasCountryButton) return 'react-aria';  // auth.openai.com 登录页
        if (hasSelect) return 'native-select';       // chatgpt.com 注册弹窗
        return 'unknown';
    }, countrySelectRef);

    console.log(`[Browser] 国家选择器类型: ${pageType}`);

    // ===== React Aria Select（auth.openai.com 登录页）=====
    if (pageType === 'react-aria') {
        // 方法 A（最可靠）: 操作底层隐藏 <select>，利用 React 的 change 事件监听
        // React Aria 的 Select 组件在底层维护一个隐藏的 <select>，
        // 通过 nativeInputValueSetter 设置值并触发 change 事件可以正确更新组件状态
        const isoCode = countryIso || await service.page.evaluate((selRef, code, hint) => {
            const select = document.querySelector(selRef);
            if (!select) return '';
            for (const opt of Array.from(select.options)) {
                if (hint && opt.text.includes(hint)) return opt.value;
                if (opt.text.includes(`(${code})`) || opt.text.includes(`+${code}`)) return opt.value;
            }
            return '';
        }, countrySelectRef, dialCode, countryHint);

        if (isoCode) {
            const result = await service.page.evaluate((selRef, iso) => {
                const select = document.querySelector(selRef);
                if (!select) return null;
                // 用原生 setter 设置值，确保 React 能检测到变化
                const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
                nativeSetter.call(select, iso);
                select.dispatchEvent(new Event('change', { bubbles: true }));
                // 验证按钮是否更新
                for (const b of document.querySelectorAll('button')) {
                    if (b.getAttribute('aria-haspopup') === 'listbox') return b.innerText.trim();
                }
                return 'changed';
            }, countrySelectRef, isoCode);

            if (result && result.includes(`+${dialCode}`)) {
                console.log(`[Browser] 已选择 (React Aria hidden select): ${result}`);
                await SLEEP(500);
                return;
            }
        }

        // 方法 B（备用）: 打开下拉，滚动虚拟化列表到目标位置，真实鼠标点击
        // 虚拟化列表每项 40px，需先确定目标 index 再滚动
        console.log(`[Browser] 方法 A 未成功，尝试方法 B: 打开下拉 + 滚动点击...`);

        // 找到并点击国家按钮
        const btnBox = await service.page.evaluate(() => {
            for (const b of document.querySelectorAll('button')) {
                if (b.getAttribute('aria-haspopup') === 'listbox' && /\+\d/.test(b.innerText)) {
                    const rect = b.getBoundingClientRect();
                    return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
                }
            }
            return null;
        });

        if (btnBox) {
            await service.page.mouse.click(btnBox.x + btnBox.w / 2, btnBox.y + btnBox.h / 2);
            await SLEEP(2000);

            // 确定目标选项的 index（从隐藏 select 中获取）
            const targetIndex = await service.page.evaluate((selRef, code, hint) => {
                const select = document.querySelector(selRef);
                if (!select) return -1;
                const options = Array.from(select.options);
                for (let i = 0; i < options.length; i++) {
                    if (hint && options[i].text.includes(hint)) return i;
                    if (options[i].text.includes(`(${code})`) || options[i].text.includes(`+${code}`)) return i;
                }
                return -1;
            }, countrySelectRef, dialCode, countryHint);

            if (targetIndex >= 0) {
                // 滚动虚拟化列表到目标位置（每项 40px）
                await service.page.evaluate((idx) => {
                    const listbox = document.querySelector('[role="listbox"]');
                    if (!listbox) return;
                    let scroller = listbox;
                    while (scroller && scroller !== document.body) {
                        const style = getComputedStyle(scroller);
                        if (style.overflow === 'auto' || style.overflow === 'scroll' ||
                            style.overflowY === 'auto' || style.overflowY === 'scroll') break;
                        scroller = scroller.parentElement;
                    }
                    if (scroller) scroller.scrollTop = idx * 40;
                }, targetIndex);
                await SLEEP(1000);

                // 查找目标国家的 ISO 代码对应的 option 元素
                const targetIso = isoCode || await service.page.evaluate((selRef, code, hint) => {
                    const select = document.querySelector(selRef);
                    if (!select) return '';
                    for (const opt of Array.from(select.options)) {
                        if (hint && opt.text.includes(hint)) return opt.value;
                    }
                    return '';
                }, countrySelectRef, dialCode, countryHint);

                // 用真实鼠标点击目标 option
                const optBox = await service.page.evaluate((iso) => {
                    const option = document.querySelector(`[data-key="${iso}"]`);
                    if (option && option.offsetParent !== null) {
                        const rect = option.getBoundingClientRect();
                        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
                    }
                    return null;
                }, targetIso);

                if (optBox) {
                    await service.page.mouse.click(optBox.x + optBox.w / 2, optBox.y + optBox.h / 2);
                    await SLEEP(1000);
                    console.log(`[Browser] 已选择 (React Aria 滚动点击) +${dialCode}`);
                    return;
                }
            }

            // 如果滚动点击也失败，关闭下拉
            await service.page.keyboard.press('Escape');
            await SLEEP(500);
        }

        console.log(`[Browser] React Aria 选择器: 所有方法均失败`);
        return;
    }

    // ===== 标准 <select> 元素（chatgpt.com 注册弹窗，select#mobile-auth-phone-country）=====
    if (pageType === 'native-select') {
        const selectResult = await service.page.evaluate((selRef, code, hint, iso) => {
            const select = document.querySelector(selRef);
            if (!select) return null;
            const options = Array.from(select.options);
            // 1. 优先按 ISO 代码精确匹配（chatgpt.com 选项 value 即国家 ISO 代码，如 ZA/US/GB）
            if (iso) {
                const target = String(iso).trim().toUpperCase();
                for (const opt of options) {
                    if (String(opt.value || '').trim().toUpperCase() === target) {
                        select.value = opt.value;
                        select.dispatchEvent(new Event('change', { bubbles: true }));
                        return opt.text;
                    }
                }
            }
            // 2. 按国家名称 + 区号匹配（选项形如「南非 ⁦(+27)⁩」）
            if (hint) {
                for (const opt of options) {
                    if (opt.text.includes(hint) && opt.text.includes(`+${code}`)) {
                        select.value = opt.value;
                        select.dispatchEvent(new Event('change', { bubbles: true }));
                        return opt.text;
                    }
                }
            }
            // 3. 按区号匹配
            for (const opt of options) {
                if (opt.text.includes(`+(${code})`) || opt.text.includes(`+${code}`)) {
                    select.value = opt.value;
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                    return opt.text;
                }
            }
            return null;
        }, countrySelectRef, dialCode, countryHint, countryIso);

        if (selectResult) {
            console.log(`[Browser] 已选择 (标准 select): ${selectResult}`);
            await SLEEP(1000);
            return;
        }
    }

    console.log(`[Browser] 未找到国家选择器，跳过`);
}

async function clickPhoneSubmitButton(service, ) {
    const submitBtn = await service.page.evaluate(() => {
        for (const b of document.querySelectorAll('button[type="submit"], button')) {
            const text = b.innerText.trim();
            const match =
                text === '继续' || text === 'Continue'
                || (text.includes('电话号码') && text.includes('继续'))
                || /continue with phone/i.test(text);
            if (!match || b.disabled) continue;
            const rect = b.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, text };
        }
        return null;
    });

    if (submitBtn) {
        console.log(`[Browser] 真实鼠标点击提交: ${submitBtn.text}`);
        await service.page.mouse.click(submitBtn.x, submitBtn.y);
        return true;
    }
    console.log('[Browser] 未找到手机号提交按钮');
    return false;
}

async function enterPhone(service, localNumber) {
    console.log(`[Browser] 输入手机号: ${localNumber}`);
    // 记录本单已输入的手机号，供 phone_account_conflict 清 cookie 后重新提交
    service.lastEnteredLocalNumber = localNumber;
    const input = await service.page.$('input[name="phoneNumberInput"], input#mobile-auth-phone, input[type="tel"]');
    await input.click({ clickCount: 3 }); // 全选已有内容
    service.logInput('phone.local_number', localNumber, '[Phone]');
    await input.type(localNumber, { delay: 50 });
    await SLEEP(500);

    // 点击手机号表单的提交按钮（真实鼠标点击，避免合成事件不生效）
    console.log('[Browser] 点击提交按钮...');
    await service.clickPhoneSubmitButton();
    await SLEEP(3000);

    // 提交手机号后可能跳转到 auth.openai.com 并触发新一轮 Cloudflare
    console.log('[Browser] 检查是否需要再次通过 Cloudflare...');
    await service.waitForCloudflare(60000);
    await SLEEP(5000);
    await service.assertNoPhoneConflict('[PhoneSubmit]');

    await service.screenshot('after-phone-submit.png');
    console.log('[Browser] 已提交手机号（截图已保存到 debug-screenshots/after-phone-submit.png）');
}

async function detectPageAfterPhone(service, ) {
    console.log('[Browser] 检测页面状态...');
    for (let i = 0; i < 10; i++) {
        try {
            const state = await service.page.evaluate(() => {
                const text = document.body?.innerText || '';
                if (text.includes('创建密码') || text.includes('Create password') || text.includes('密码'))
                    return 'password';
                if (text.includes('验证码') || text.includes('code') || text.includes('verification'))
                    return 'sms';
                return 'loading';
            });
            if (state !== 'loading') {
                console.log(`[Browser] 页面状态: ${state}`);
                return state;
            }
        } catch (e) { /* context destroyed */ }
        await SLEEP(2000);
    }
    console.log('[Browser] 页面状态不确定，默认为 password');
    return 'password';
}

async function enterSmsCode(service, code) {
    console.log(`[Browser] 输入验证码: ${code}`);
    await SLEEP(2000);

    // 用 Puppeteer 原生方法找到输入框并点击聚焦
    const inputs = await service.page.$$('input:not([type="hidden"]):not([type="password"])');
    let targetInput = null;
    for (const inp of inputs) {
        const info = await inp.evaluate(el => ({
            name: el.name, visible: el.offsetParent !== null, type: el.type,
        }));
        if (info.visible && info.name !== 'phoneNumberInput' && info.id !== 'mobile-auth-phone') {
            targetInput = inp;
            break;
        }
    }

    if (targetInput) {
        // 用 Puppeteer 原生 click 聚焦，再用 type 输入（确保键盘事件发到正确元素）
        await targetInput.click({ clickCount: 3 });
        await SLEEP(300);
        service.logInput('sms.code', code, '[SMS]');
        await targetInput.type(code, { delay: 80 });
        console.log('[Browser] 验证码已输入');
    } else {
        // 兜底：直接键盘输入
        console.log('[Browser] 未找到输入框，尝试 Tab + 键盘输入...');
        await service.page.keyboard.press('Tab');
        await SLEEP(300);
        service.logInput('sms.code', code, '[SMS]');
        await service.page.keyboard.type(code, { delay: 80 });
    }

    await SLEEP(1000);

    // 点击提交（真实鼠标点击：验证码提交按钮在 React 页面同样不响应合成事件）
    await service.clickRealSubmitButton(['验证', 'Verify', '继续', 'Continue', 'Submit', '下一步', 'Next']);
    await SLEEP(3000);
}

async function completeProfile(service, userData, onSmsNeeded) {
    console.log('[Browser] 开始填写注册资料...');
    let lastHandledUrl = '';
    let phoneSubmitRetried = false;
    let createAccountRetry = 0;
    // phone_account_conflict 处理：URL 连续出现 error=phone_account_conflict 超过 3 次时，
    // 视为上次运行结束后残留的 ChatGPT/OpenAI 登录态 cookie 未清除，
    // 此时清除登录态 cookie 并重新走一遍手机号注册；重试后仍冲突才判定号码真实已注册。
    let phoneAccountConflictRounds = 0;
    let phoneAccountConflictRecovered = false;

    for (let round = 0; round < 30; round++) {
        await SLEEP(3000);

        let pageState;
        try {
            pageState = await service.page.evaluate(() => {
                const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
                const visibleInputs = inputs.filter(i => i.offsetParent !== null);
                return {
                    inputs: inputs.map(i => ({ type: i.type, name: i.name, placeholder: i.placeholder, id: i.id })),
                    text: (document.body.innerText || '').substring(0, 1500),
                    url: location.href,
                    hasPhoneInput: visibleInputs.some(i => i.name === 'phoneNumberInput' || i.id === 'mobile-auth-phone' || i.type === 'tel'),
                    hasPasswordInput: visibleInputs.some(i => i.type === 'password'),
                    hasOneTimeCodeInput: visibleInputs.some(i =>
                        i.autocomplete === 'one-time-code'
                        || (i.inputMode === 'numeric' && Number(i.maxLength) === 6)
                        || (Number(i.maxLength) === 6 && /code|otp|验证码/i.test(`${i.name} ${i.placeholder} ${i.id}`))
                    ),
                    hasComposer: !!document.querySelector('textarea'),
                };
            });
        } catch (e) {
            console.log(`[Browser] Round ${round}: 页面上下文变化，等待...`);
            lastHandledUrl = '';
            continue;
        }

        const url = pageState.url;
        const isPasswordPage = url.includes('password') || pageState.inputs.some(i => i.type === 'password');
        const text = String(pageState.text || '');
        const phoneConflict = service.findPhoneConflictDetails(pageState);
        // 仅当 URL 落在 ChatGPT 主域（排除 auth.openai.com 登录/注册页）时才可能算"已到主页"
        const isChatGptMain = url.includes('chatgpt.com') && !url.includes('auth.openai.com');

        // URL 级 phone_account_conflict（auth.openai.com/log-in?error=phone_account_conflict）：
        // 必须在「页面未变化」判断之前处理，确保每轮都能累加计数；
        // 连续超过 3 次 → 清 cookie 重试策略。
        if (/error=phone_account_conflict/i.test(url)) {
            phoneAccountConflictRounds += 1;
            console.log(`[Browser] Round ${round}: 检测到 phone_account_conflict（本单第 ${phoneAccountConflictRounds} 次，连续超过 3 次将清除 ChatGPT/OpenAI 登录态 cookie 后重试）`);
            if (!phoneAccountConflictRecovered && phoneAccountConflictRounds > 3) {
                phoneAccountConflictRecovered = true;
                phoneAccountConflictRounds = 0;
                console.log('[Browser] 连续超过 3 次 phone_account_conflict，判定为上次运行未清除 ChatGPT/OpenAI 登录态 cookie，开始清除并重新尝试...');
                await service.clearChatGptSession();
                await service.navigateToSignup();
                if (service.lastEnteredLocalNumber && service.lastPhoneCountry) {
                    await service.selectCountry(
                        service.lastPhoneCountry.dialCode,
                        service.lastPhoneCountry.name,
                        service.lastPhoneCountry.isoCode
                    );
                    await service.enterPhone(service.lastEnteredLocalNumber);
                } else {
                    console.warn('[Browser] 缺少上次输入的手机号/国家信息，无法重新提交，继续观察页面...');
                }
                lastHandledUrl = '';
                continue;
            }
            if (phoneAccountConflictRecovered) {
                const conflictErr = new Error(`当前手机号已存在账号或已被绑定: ${url}`);
                conflictErr.code = 'PHONE_ALREADY_REGISTERED';
                conflictErr.noRetryDelay = true;
                throw conflictErr;
            }
            continue;
        }
        // 未命中冲突 URL，重置连续计数
        phoneAccountConflictRounds = 0;

        if (phoneConflict) {
            await service.throwPhoneConflictError(phoneConflict, '[Phase1]');
        }

        const accountCreateFailed =
            url.includes('/auth/error') ||
            /创建帐户失败|创建账户失败|failed to create account|couldn'?t create/i.test(text);
        if (accountCreateFailed) {
            // OpenAI 提示「创建账户失败，请重试」：先按页面建议再点一次「继续」（限 2 次），
            // 避免瞬时服务端错误直接放弃并烧掉号码。
            if (createAccountRetry < 2) {
                createAccountRetry += 1;
                console.log(`[Browser] 检测到创建失败文案，第 ${createAccountRetry}/2 次点击「继续」重试...`);
                await service.clickRealSubmitButton(['继续', 'Continue', '重试', 'Retry']);
                await SLEEP(3000);
                await service.waitForCloudflare(30000).catch(() => {});
                await SLEEP(3000);
                lastHandledUrl = url;
                continue;
            }
            await service.screenshot('account-create-failed.png').catch(() => {});
            const err = new Error(`创建账号失败，页面停在: ${url}`);
            err.code = 'ACCOUNT_CREATE_FAILED';
            err.shouldCancelActivation = true;
            throw err;
        }

        // 如果页面没变化，跳过（防止重复操作）
        if (url === lastHandledUrl && !isPasswordPage) {
            console.log(`[Browser] Round ${round}: 页面未变化，等待...`);
            continue;
        }

        console.log(`[Browser] Round ${round}: ${url.substring(0, 70)}, inputs=${pageState.inputs.length}`);

        // 完成判定：仅当确实已登录 ChatGPT 主页（无登录弹窗/手机号/密码/验证码输入框）才算成功。
        // 不能只看 URL —— 提交手机号后若弹窗仍开着（URL 仍是 chatgpt.com/），绝不能保存无效账号。
        if (isChatGptMain) {
            const stillInSignupFlow =
                pageState.hasPhoneInput
                || pageState.hasPasswordInput
                || /登录或注册|Log in or sign up|创建密码|create password|确认一下你的年龄/i.test(text)
                || (pageState.hasOneTimeCodeInput && /验证码|verification|one[-\s]?time|短信验证/i.test(text));
            if (!stillInSignupFlow) {
                console.log(`[Browser] 注册完成，已到达 ChatGPT 主页（composer=${pageState.hasComposer}）！`);
                return true;
            }
            console.log(`[Browser] 仍在 chatgpt.com 注册流程（phone=${pageState.hasPhoneInput}, pwd=${pageState.hasPasswordInput}, otp=${pageState.hasOneTimeCodeInput}），继续处理...`);
        }

        // about-you 页面：全名 + 年龄/生日
        
        if (url.includes('about-you') || url.includes('about_you')) {
            console.log('[Browser] 到达 about-you 页面...');
            await service.fillAboutYouAndSubmit(userData.fullName, userData.age, userData.birthDate, '[Phase1]');
            await service.screenshot('about-you-filled.png');
            lastHandledUrl = url;
            continue;
        }

        // 密码页
        if (isPasswordPage) {
            const isLoginPasswordPage =
                url.includes('/log-in/password') ||
                text.includes('忘记密码') ||
                text.toLowerCase().includes('forgot password');

            if (isLoginPasswordPage) {
                const err = new Error('当前手机号已存在账号，落到了登录密码页');
                err.code = 'PHONE_ALREADY_REGISTERED';
                err.noRetryDelay = true;
                throw err;
            }

            console.log('[Browser] 填写密码...');
            const pwdInputs = await service.page.$$('input[type="password"]');
            if (pwdInputs.length === 0) {
                throw new Error('密码页未找到 password 输入框');
            }
            for (let index = 0; index < pwdInputs.length; index += 1) {
                await service.fillPasswordElement(
                    pwdInputs[index],
                    userData.password,
                    index === 0 ? 'register.password' : `register.password.${index + 1}`,
                    '[Phase1]'
                );
            }
            await SLEEP(500);
            await service.page.keyboard.press('Enter').catch(() => {});
            await SLEEP(1000);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next', '创建账号', 'Create account']);
            lastHandledUrl = '';
            continue;
        }

        // SMS 验证码页：auth.openai.com 的 contact-verification，或 chatgpt.com 域内弹窗验证码
        const smsVerificationPage =
            url.includes('contact-verification') || url.includes('verify')
            || (isChatGptMain && pageState.hasOneTimeCodeInput && /验证码|verification|one[-\s]?time|短信验证|code/i.test(text));
        if (smsVerificationPage && !pageState.hasPhoneInput && !pageState.hasPasswordInput) {
            console.log('[Browser] 检测到验证码页面，需要 SMS 验证码');
            if (onSmsNeeded) {
                const code = await onSmsNeeded();
                if (code) {
                    await service.enterSmsCode(code);
                    lastHandledUrl = url;
                    continue;
                }
                console.log('[Browser] 验证码尚未收到，等待页面变化...');
                lastHandledUrl = url;
                continue;
            }
        }

        // 提交手机号后页面未跳转的兜底：弹窗仍开着且未重试过，用真实鼠标再点一次提交
        if (isChatGptMain && pageState.hasPhoneInput && !phoneSubmitRetried) {
            console.log('[Browser] 提交手机号后页面未跳转，补充真实鼠标点击提交...');
            await service.clickPhoneSubmitButton();
            phoneSubmitRetried = true;
            await SLEEP(3000);
            await service.waitForCloudflare(60000);
            await SLEEP(3000);
            lastHandledUrl = url;
            continue;
        }

        // 姓名输入
        const nameInput = pageState.inputs.find(i =>
            i.name.toLowerCase().includes('name') ||
            i.placeholder.includes('姓名') || i.placeholder.includes('全名') ||
            i.placeholder.includes('name') || i.id.includes('name')
        );
        if (nameInput) {
            console.log('[Browser] 填写姓名...');
            const sel = nameInput.id ? `#${nameInput.id}` : `input[name="${nameInput.name}"]`;
            service.logInput('register.full_name', userData.fullName, '[Phase1]');
            await service.page.type(sel, userData.fullName, { delay: 30 });
            await SLEEP(500);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next', '创建账号', 'Create account']);
            continue;
        }

        // 生日输入
        const dateInput = pageState.inputs.find(i =>
            i.type === 'date' || i.name.includes('birth') || i.name.includes('date') ||
            i.placeholder.includes('生日') || i.placeholder.includes('出生')
        );
        if (dateInput) {
            console.log('[Browser] 填写出生日期...');
            const sel = dateInput.id ? `#${dateInput.id}` : `input[name="${dateInput.name}"]`;
            service.logInput('register.birth_date', userData.birthDate, '[Phase1]');
            await service.page.type(sel, userData.birthDate, { delay: 30 });
            await SLEEP(500);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next', '创建账号', 'Create account']);
            continue;
        }

        // 同意/接受/开始按钮（去掉「继续」：它在 chatgpt.com 首页会误命中「继续使用 Google 登录」等第三方入口）
        for (const btnText of ['同意', '接受', 'Agree', 'Accept', "I'm okay", '好的', '确定', '开始']) {
            try {
                await service.clickButtonByText(btnText, 1500);
                console.log(`[Browser] 点击了「${btnText}」`);
                break;
            } catch (e) {}
        }
    }

    throw new Error('注册流程超时：卡在资料填写阶段，页面未继续跳转');
}

async function clickRealSubmitButton(service, preferredTexts = ['继续', 'Continue', '下一步', 'Next', '验证', 'Verify', 'Submit', '创建账号', 'Create account', 'Sign up']) {
    const btnPos = await service.page.evaluate((preferred) => {
        const buttons = Array.from(document.querySelectorAll('button[type="submit"], button'));
        const visible = buttons.filter((b) => {
            if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
            const rect = b.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        });
        const pick = (list) => {
            for (const b of list) {
                const text = (b.innerText || b.textContent || '').trim();
                if (preferred.some((t) => text === t || text.includes(t))) return b;
            }
            return null;
        };
        const target = pick(visible) || (visible.length > 0 ? visible[0] : null);
        if (!target) return null;
        target.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = target.getBoundingClientRect();
        return {
            x: rect.x + rect.width / 2,
            y: rect.y + rect.height / 2,
            text: (target.innerText || target.textContent || '').trim() || '(no text)',
        };
    }, preferredTexts);

    if (!btnPos) {
        console.log('[Browser] 未找到可点击的提交按钮（真实点击）');
        return false;
    }
    console.log(`[Browser] 真实鼠标点击提交: ${btnPos.text}`);
    await service.page.mouse.click(btnPos.x, btnPos.y);
    return true;
}

async function clickSubmitButton(service, ) {
    const result = await service.page.evaluate(() => {
        const labels = ['继续', 'Continue', '下一步', 'Next', '创建账号', 'Create account', 'Sign up'];
        const buttons = Array.from(document.querySelectorAll('button[type="submit"], button, [role="button"]'));
        const isVisible = (el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
        };
        const isDisabled = (el) => el.disabled || el.getAttribute('aria-disabled') === 'true';
        const candidates = buttons.filter(el => isVisible(el) && !isDisabled(el));
        const target =
            candidates.find(el => labels.includes((el.innerText || el.textContent || '').trim())) ||
            candidates.find(el => el.matches('button[type="submit"]')) ||
            candidates[0];

        if (!target) {
            return {
                clicked: false,
                buttons: buttons.slice(0, 10).map(el => ({
                    text: (el.innerText || el.textContent || '').trim(),
                    disabled: isDisabled(el),
                    visible: isVisible(el),
                })),
            };
        }

        target.scrollIntoView({ block: 'center', inline: 'center' });
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
            target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        });
        target.click?.();
        return {
            clicked: true,
            text: (target.innerText || target.textContent || '').trim(),
        };
    });

    if (result?.clicked) {
        console.log(`[Browser] 点击提交按钮: ${result.text || '(no text)'}`);
    } else {
        console.log(`[Browser] 未找到可点击提交按钮: ${JSON.stringify(result?.buttons || [])}`);
    }
    await SLEEP(3000);
}

async function clickResendEmailButton(service, ) {
    const labels = ['重新发送电子邮件', '重新发送邮件', '重新发送', 'Resend email', 'Resend code', 'Resend'];
    console.log('[Browser] 尝试点击重新发送邮箱验证码按钮...');
    await service.clickButtonByText(labels, 5000);
    await SLEEP(3000);
    await service.waitForCloudflare(30000).catch(() => {});
    console.log('[Browser] 已触发重新发送邮箱验证码');
}

async function clearEmailCodeInput(service, ) {
    await service.page.evaluate(() => {
        const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
        const target = inputs.find(i => i.name !== 'phoneNumberInput' && i.id !== 'mobile-auth-phone' && i.type !== 'tel' && ['text', 'number', ''].includes(i.type));
        if (!target) return false;
        target.focus();
        target.value = '';
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    }).catch(() => false);
}

function getPhoneCountry(service, country = {}) {
    const hasHeroSmsCountry = country.heroSmsCountry !== undefined
        && country.heroSmsCountry !== null
        && String(country.heroSmsCountry).trim() !== '';
    return {
        isoCode: String(country.isoCode || '').trim().toUpperCase(),
        dialCode: String(country.dialCode || '').replace(/^\+/, '').trim(),
        name: String(country.name || country.countryHint || '').trim(),
        heroSmsCountry: hasHeroSmsCountry && Number.isFinite(Number(country.heroSmsCountry))
            ? Number(country.heroSmsCountry)
            : null,
    };
}

function getLocalPhoneNumber(service, phone, country = {}) {
    const normalizedPhone = String(phone || '').trim();
    const { dialCode } = service.getPhoneCountry(country);
    if (!normalizedPhone) return '';
    if (dialCode && normalizedPhone.startsWith(`+${dialCode}`)) {
        return normalizedPhone.slice(dialCode.length + 1);
    }
    return normalizedPhone.replace(/^\+/, '');
}

async function loginAndCompleteProfile(service, opts) {
    const { phone, password, fullName, birthDate, phoneCountry, onSmsNeeded } = opts;
    const resolvedPhoneCountry = service.getPhoneCountry(phoneCountry);

    // 1. 导航到 chatgpt.com
    console.log('[Phase1.5] 导航到 chatgpt.com...');
    await service.safeGoto('https://chatgpt.com');
    await service.waitForCloudflare();

    // 2. 等待页面渲染，检查是否已登录
    console.log('[Phase1.5] 等待页面渲染...');
    await SLEEP(5000);

    // 检查是否已登录（没有「登录」按钮说明已登录）
    const hasLoginBtn = await service.page.evaluate(() => {
        for (const b of document.querySelectorAll('button, a')) {
            const text = b.innerText.trim();
            if (text === '登录' || text === 'Log in') return true;
        }
        return false;
    });

    if (!hasLoginBtn) {
        console.log('[Phase1.5] 已处于登录状态，跳过');
        return true;
    }

    console.log('[Phase1.5] 点击「登录」...');
    await service.clickButtonByText('登录');

    // 3. 等待登录弹窗 → 选手机登录
    await service.waitForTextOnPage('登录或注册', 15000);
    await SLEEP(1000);
    console.log('[Phase1.5] 点击「继续使用手机登录」...');
    await service.clickButtonByText([
        '使用电话号码继续',
        '继续使用手机登录',
        '手机登录',
        'Continue with phone number',
        'Continue with phone',
    ], 10000);

    // 4. 输入手机号（新版弹窗为 input#mobile-auth-phone）
    await service.waitFor('input[name="phoneNumberInput"], input#mobile-auth-phone, input[type="tel"]', 15000);
    await service.selectCountry(
        resolvedPhoneCountry.dialCode,
        resolvedPhoneCountry.name,
        resolvedPhoneCountry.isoCode
    );
    const localNumber = service.getLocalPhoneNumber(phone, resolvedPhoneCountry);
    await service.enterPhone(localNumber);

    // 5. 循环处理后续页面（密码、about-you、验证等）
    console.log('[Phase1.5] 开始处理登录后续步骤...');
    let lastHandledUrl = '';

    for (let round = 0; round < 20; round++) {
        await SLEEP(3000);

        let pageState;
        try {
            pageState = await service.page.evaluate(() => {
                const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"])'));
                const visibleInputs = inputs.filter(i => i.offsetParent !== null);
                return {
                    inputs: inputs.map(i => ({
                        type: i.type, name: i.name, placeholder: i.placeholder,
                    })),
                    text: (document.body.innerText || '').substring(0, 1500),
                    url: location.href,
                    btns: Array.from(document.querySelectorAll('button')).map(b => b.innerText.trim()).filter(t => t),
                    hasPhoneInput: visibleInputs.some(i => i.name === 'phoneNumberInput' || i.id === 'mobile-auth-phone' || i.type === 'tel'),
                    hasPasswordInput: visibleInputs.some(i => i.type === 'password'),
                    hasOneTimeCodeInput: visibleInputs.some(i =>
                        i.autocomplete === 'one-time-code'
                        || (i.inputMode === 'numeric' && Number(i.maxLength) === 6)
                        || (Number(i.maxLength) === 6 && /code|otp|验证码/i.test(`${i.name} ${i.placeholder} ${i.id}`))
                    ),
                };
            });
        } catch (e) {
            console.log(`[Phase1.5] Round ${round}: 页面上下文变化，等待...`);
            lastHandledUrl = '';
            continue;
        }

        const url = pageState.url;
        console.log(`[Phase1.5] Round ${round}: ${url.substring(0, 70)}`);

        // 走错路径检测：登录流不应进入 Google/Apple/Microsoft 等第三方登录页。
        // 若进入，说明前面误点了第三方登录入口（如首页兜底点到「继续使用 Google 登录」），
        // 此时绝不能继续在第三方页面填 OpenAI 密码，直接失败重试。
        const THIRD_PARTY_DOMAIN_RE = /accounts\.google\.com|appleid\.apple\.com|login\.live\.com|login\.microsoftonline\.com|github\.com|facebook\.com/i;
        if (THIRD_PARTY_DOMAIN_RE.test(url)) {
            await service.screenshot('phase1.5-wrong-path.png').catch(() => {});
            console.error(`[Phase1.5] 登录流程进入第三方登录页（${url.substring(0, 100)}），判定走错路径`);
            const wrongPathErr = new Error('Phase1.5 登录走错路径，进入了第三方登录页（可能误点了 Google 等第三方登录按钮）');
            wrongPathErr.code = 'PHASE1_5_WRONG_PATH';
            throw wrongPathErr;
        }
        const isOpenAiAuth = url.includes('auth.openai.com');

        // 完成：到达 ChatGPT 主页（须同时满足：无登录弹窗、无手机号/密码/验证码输入框，才算真正登录成功）
        if (url.includes('chatgpt.com') && !url.includes('auth.openai.com')) {
            // 排除错误页面和弹窗中的情况
            if (url.includes('auth/error')) {
                console.log(`[Phase1.5] 检测到错误页面: ${url}`);
                // 尝试点重试或回到首页
                try { await service.clickButtonByText('重试', 3000); } catch (e) {}
                await SLEEP(3000);
                lastHandledUrl = url;
                continue;
            }
            const isMainPage = !pageState.text.includes('登录或注册')
                && !pageState.text.includes('确认一下你的年龄')
                && !pageState.text.includes('about-you')
                && !pageState.hasPhoneInput
                && !pageState.hasPasswordInput
                && !pageState.hasOneTimeCodeInput;
            if (isMainPage) {
                console.log('[Phase1.5] 已到达 ChatGPT 主页，登录完成！');
                return true;
            }
        }

        if (url === lastHandledUrl) continue;

        // 密码页（仅限 OpenAI 认证域；在 Google/Apple 等第三方页面上绝不填写密码）
        if (isOpenAiAuth && (url.includes('password') || pageState.inputs.some(i => i.type === 'password'))) {
            console.log('[Phase1.5] 填写密码...');
            await service.fillPasswordInput('input[type="password"]', password, 'phase1_5.password', '[Phase1.5]');
            await SLEEP(500);
            await service.page.keyboard.press('Enter').catch(() => {});
            await SLEEP(1000);
            await service.clickRealSubmitButton(['继续', 'Continue', '下一步', 'Next']);
            await SLEEP(3000);
            await service.waitForCloudflare(60000);
            await SLEEP(3000);
            await service.detectCredentialError('[Phase1.5]');
            lastHandledUrl = url;
            continue;
        }

        // SMS 验证码页（仅限 OpenAI 认证域，且不在手机号/密码输入页误触发）
        if (isOpenAiAuth && !pageState.hasPhoneInput
            && (pageState.text.includes('验证码') || pageState.text.includes('verification')
                || pageState.text.includes('短信验证') || pageState.hasOneTimeCodeInput)) {
            if (typeof onSmsNeeded === 'function') {
                console.log('[Phase1.5] 检测到 SMS 验证码输入页...');
                const smsCode = await onSmsNeeded();
                if (smsCode) {
                    await service.enterSmsCode(smsCode);
                    await SLEEP(3000);
                    await service.waitForCloudflare(30000);
                    lastHandledUrl = url;
                    continue;
                }
            } else {
                console.log('[Phase1.5] 检测到验证码页，但未提供 onSmsNeeded 回调');
            }
        }

        // about-you 页面：全名 + 生日
        if (url.includes('about-you') || url.includes('about_you')
            || pageState.text.includes('确认一下你的年龄') || pageState.text.includes('你的年龄是多少')) {
            console.log('[Phase1.5] 检测到 about-you 页面...');
            const age = new Date().getFullYear() - parseInt(birthDate);
            await service.fillAboutYouAndSubmit(fullName, age, birthDate, '[Phase1.5]');
            await service.screenshot('phase1.5-about-you.png');
            lastHandledUrl = url;
            continue;
        }

        // 同意/接受/开始按钮（仅限 OpenAI 认证域内兜底；去掉「继续」防误点第三方登录入口）
        if (isOpenAiAuth) {
            for (const btnText of ['同意', '接受', 'Agree', 'Accept', "I'm okay", '好的', '确定', '开始']) {
                try {
                    await service.clickButtonByText(btnText, 1500);
                    console.log(`[Phase1.5] 点击了「${btnText}」`);
                    break;
                } catch (e) {}
            }
        }
    }

    console.log('[Phase1.5] 登录流程完成（可能未到达主页）');
    return false;
}

module.exports = {
    clearChatGptSession,
    logInput,
    fillPasswordElement,
    fillPasswordInput,
    detectCredentialError,
    checkVisibleCheckboxes,
    fillAboutYouAndSubmit,
    navigateToSignup,
    findCountrySelectRef,
    selectCountry,
    clickPhoneSubmitButton,
    enterPhone,
    detectPageAfterPhone,
    enterSmsCode,
    completeProfile,
    clickRealSubmitButton,
    clickSubmitButton,
    clickResendEmailButton,
    clearEmailCodeInput,
    getPhoneCountry,
    getLocalPhoneNumber,
    loginAndCompleteProfile,
};

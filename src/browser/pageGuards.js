/**
 * 页面守卫与通用等待（safeGoto / Cloudflare / 按钮文本点击 / 各种 waitFor / 截图）
 * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），
 * 方法体逐字迁移，仅 this. → service.，行为零变化。
 */
const SLEEP = (ms) => new Promise(r => setTimeout(r, ms));
const fs = require('fs');
const path = require('path');

async function safeGoto(service, url, { waitUntil = 'domcontentloaded', timeout = 60000, retries = 2 } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
        try {
            await service.page.goto(url, { waitUntil, timeout });
            return true;
        } catch (error) {
            lastError = error;
            const msg = String(error?.message || '');
            const isNavigationIssue = /frame was detached|ERR_ABORTED|net::ERR_|navigation timeout|target closed|execution context was destroyed/i.test(msg);
            let currentUrl = '';
            try {
                currentUrl = String(service.page?.url?.() || '');
            } catch (e) {
                currentUrl = '';
            }
            console.warn(`[Browser] 导航 ${url} 第 ${attempt} 次失败: ${msg} | 当前URL: ${currentUrl.substring(0, 120)}`);
            if (isNavigationIssue && currentUrl && /^https?:\/\//i.test(currentUrl) && !currentUrl.includes('chrome-error')) {
                console.log(`[Browser] 页面已实际到达 ${currentUrl.substring(0, 120)}，继续流程`);
                return true;
            }
            if (attempt > retries) {
                throw error;
            }
            await SLEEP(2000);
        }
    }
    throw lastError;
}

async function waitForCloudflare(service, timeout = 60000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            const title = await service.page.title();
            if (!title.includes('moment') && !title.includes('稍候') && !title.includes('Checking')) {
                console.log('[Browser] Cloudflare 验证通过');
                return;
            }
        } catch (e) {
            // 页面导航时 context 可能被销毁，等一下再试
        }
        await SLEEP(3000);
    }
    throw new Error('Cloudflare 验证超时');
}

async function clickButtonByText(service, text, timeout = 10000) {
    const candidates = Array.isArray(text) ? text : [text];
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const handle = await service.page.evaluateHandle((texts) => {
            const elements = Array.from(document.querySelectorAll('button, [role="button"], a'));
            return elements.find((el) => {
                const innerText = el.innerText || el.textContent || '';
                const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
                return !disabled && texts.some(t => innerText.includes(t));
            }) || null;
        }, candidates).catch(() => null);

        const element = handle?.asElement?.();
        if (element) {
            try {
                await element.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center' }));
                await SLEEP(250);
                await element.click({ delay: 80 });
                await handle.dispose().catch(() => {});
                return;
            } catch (error) {
                await service.page.evaluate((el) => {
                    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
                        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                    });
                }, element).catch(() => {});
                await handle.dispose().catch(() => {});
                return;
            }
        }

        await handle?.dispose?.().catch(() => {});
        await SLEEP(1000);
    }
    throw new Error(`找不到包含"${candidates.join('" / "')}"的按钮`);
}

async function waitFor(service, selector, timeout = 30000) {
    await service.page.waitForSelector(selector, { timeout });
}

async function waitForTextOnPage(service, text, timeout = 30000) {
    const candidates = Array.isArray(text) ? text : [text];
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            const found = await service.page.evaluate((texts) => {
                const bodyText = document.body?.innerText || '';
                return texts.some(t => bodyText.includes(t));
            }, candidates);
            if (found) return;
        } catch (e) { /* context destroyed during navigation */ }
        await SLEEP(1000);
    }
    throw new Error(`等待文字"${candidates.join('" / "')}"超时`);
}

async function waitForButtonByText(service, text, timeout = 30000) {
    const candidates = Array.isArray(text) ? text : [text];
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            const found = await service.page.evaluate((texts) => {
                for (const b of document.querySelectorAll('button, [role="button"], a')) {
                    const innerText = b.innerText || '';
                    if (texts.some(t => innerText.includes(t))) return true;
                }
                return false;
            }, candidates);
            if (found) return;
        } catch (e) { /* context destroyed during navigation */ }
        await SLEEP(2000);
    }
    throw new Error(`等待按钮"${candidates.join('" / "')}"超时`);
}

async function screenshot(service, filename) {
    const screenshotDir = path.resolve(process.cwd(), 'debug-screenshots');
    fs.mkdirSync(screenshotDir, { recursive: true });
    // 只接受不含路径分隔符的简单文件名，避免把任意输入拼进文件路径
    const basename = path.basename(String(filename || '')).replace(/[\\/:*?"<>|]/g, '_');
    const screenshotPath = path.join(screenshotDir, basename);
    await service.page.screenshot({ path: screenshotPath });
    console.log(`[Browser] 截图: ${screenshotPath}`);
}

function normalizeComparableText(service, value = '') {
    return String(value || '').trim().toLowerCase();
}

function normalizePhoneDigits(service, value = '') {
    return String(value || '').replace(/\D+/g, '');
}

module.exports = {
    safeGoto,
    waitForCloudflare,
    clickButtonByText,
    waitFor,
    waitForTextOnPage,
    waitForButtonByText,
    screenshot,
    normalizeComparableText,
    normalizePhoneDigits,
};

/**
 * 接管模式启动路径：连上「已经打开的」指纹浏览器窗口（CDP），不新建浏览器、不改指纹。
 * 由 browserService.launch() 在 browserOptions.attachPort 存在时调用。
 */

async function launchAttached(service) {
    const puppeteer = require('puppeteer-core');
    const port = service.browserOptions.attachPort;
    const browserURL = `http://127.0.0.1:${port}`;
    console.log(`[Browser] 接管已打开的指纹浏览器: CDP ${browserURL}`);

    service.browser = await puppeteer.connect({ browserURL, defaultViewport: null });
    // 选标签页优先级：空白页 > 已在 muse 的页 > 不含 adspower 自检页的页 > 新建
    const pages = await service.browser.pages();
    const isBlank = (u) => !u || /^about:blank$/i.test(u);
    let page = pages.find((p) => isBlank(p.url()))
        || pages.find((p) => /muse\.ai/i.test(p.url() || ''))
        || pages.find((p) => {
            const u = p.url() || '';
            return u && !/start\.adspower\.net|api\.country\.is|chrome:\/\//.test(u);
        });
    if (!page) page = await service.browser.newPage();

    service.page = page;
    service.attachedSession = { port, detached: false };
    await page.bringToFront().catch(() => {});
    console.log(`[Browser] 已接管标签页: ${page.url() || '(空白)'}`);
}

/**
 * 接管模式的收尾：只断开 CDP 连接，绝不关闭用户的浏览器窗口。
 */
async function detachAttached(service) {
    if (!service.browser) return;
    try {
        if (typeof service.browser.disconnect === 'function') service.browser.disconnect();
    } catch (e) {
        console.warn(`[Browser] 断开接管连接失败: ${e.message}`);
    }
    service.browser = null;
    service.page = null;
    service.attachedSession = null;
}

module.exports = { launchAttached, detachAttached };

/** 清掉接管环境里的浏览器数据（Cookie/Storage），复位半成品 Meta 会话 */
const { pickAttachable } = require('../src/attachCdp');
const puppeteer = require('puppeteer-core');

(async () => {
    const port = process.argv[2];
    const p = pickAttachable(port);
    if (!p) { console.log('[clear] 没有可接管环境'); return; }
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${p.port}`, defaultViewport: null });
    const pages = await browser.pages();
    const page = pages[0];
    const client = await page.createCDPSession();
    await client.send('Network.clearBrowserCookies');
    for (const origin of ['https://muse.ai', 'https://www.muse.ai', 'https://www.facebook.com', 'https://www.meta.com', 'https://accounts.meta.com']) {
        await client.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {});
    }
    console.log('[clear] 已清 cookie + storage 于', `127.0.0.1:${p.port}`);
    browser.disconnect();
})();

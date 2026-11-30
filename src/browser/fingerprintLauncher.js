/**
 * 指纹浏览器启动路径（API 建 profile 绑代理 → open → CDP 连接）+ profile 收尾
 * 由 browserService.js 拆分而来（2026-10-27 架构治理）：函数第一个参数统一为 service（BrowserService 实例），
 * 方法体逐字迁移，仅 this. → service.，行为零变化。
 */

async function launchFingerprint(service, ) {
    const fp = service.browserOptions.fingerprint;
    const { createDriver } = require('../fingerprintBrowser');
    const driver = createDriver(fp.kind, fp.settings || {});
    const profileName = `muse-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    console.log(`[Browser] 指纹浏览器(${fp.kind}) 建 profile: ${profileName}` + (service.proxy ? ` | 绑定代理 ${service.proxy.host}:${service.proxy.port}` : ' | 无代理'));
    const profileId = await driver.createProfile(profileName, service.proxy);
    service.fingerprintSession = {
        driver,
        profileId,
        deleteAfterRun: fp.deleteAfterRun !== false,
    };
    try {
        const opened = await driver.openProfile(profileId);
        console.log(`[Browser] 指纹浏览器已打开，调试端点: ${opened.endpoint}`);
        const puppeteer = require('puppeteer-core');
        const connectOptions = { defaultViewport: null };
        if (opened.endpointType === 'ws') connectOptions.browserWSEndpoint = opened.endpoint;
        else connectOptions.browserURL = opened.endpoint;
        service.browser = await puppeteer.connect(connectOptions);
        const pages = await service.browser.pages();
        service.page = (pages && pages.length > 0) ? pages[0] : await service.browser.newPage();
        await service.page.bringToFront();
        await service.page.setViewport({ width: 1280, height: 900 });
        // 与本地 Chrome 路径一致的地区伪装
        const locale = service.browserOptions.locale || 'zh-CN';
        await service.page.setExtraHTTPHeaders({
            'Accept-Language': locale === 'zh-CN' ? 'zh-CN,zh;q=0.9,en;q=0.8' : `${locale},en;q=0.9`,
        });
        await service.page.evaluateOnNewDocument((loc) => {
            window.__museLocale = loc;
            Object.defineProperty(navigator, 'language', { get: () => loc });
            Object.defineProperty(navigator, 'languages', {
                get: () => loc === 'zh-CN' ? ['zh-CN', 'zh', 'en-US', 'en'] : [loc, 'en'],
            });
        }, locale);
        if (service.browserOptions.timezone) {
            await service.page.emulateTimezone(service.browserOptions.timezone);
            console.log(`[Browser] 时区伪装: ${service.browserOptions.timezone}`);
        }
        console.log(`[Browser] 指纹浏览器已连接 (profile=${profileId}, 1280x900)`);
    } catch (error) {
        // 启动失败也要把 profile 收尾，别在指纹浏览器里堆垃圾
        await closeFingerprintSession(service);
        throw error;
    }
}

async function closeFingerprintSession(service, ) {
    const session = service.fingerprintSession;
    service.fingerprintSession = null;
    if (!session) return;
    const { driver, profileId, deleteAfterRun } = session;
    await driver.closeProfile(profileId).catch(() => {});
    if (deleteAfterRun) {
        await driver.deleteProfile(profileId).catch(() => {});
        console.log(`[Browser] 指纹浏览器 profile 已删除: ${profileId}`);
    }
}

module.exports = {
    launchFingerprint,
    closeFingerprintSession,
};

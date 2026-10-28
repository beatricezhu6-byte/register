/**
 * 比特浏览器连通性实测：建 profile → 开窗 → 关窗 → 删 profile
 * 用法：node scripts/_bit_probe.js
 */
const config = require('../src/config');
const { createDriver } = require('../src/fingerprintBrowser');

(async () => {
    const driver = createDriver('bit', { apiBase: config.bitApiBase || 'http://127.0.0.1:54345', apiToken: config.bitApiToken || '' });
    try {
        const ping = await driver.ping();
        console.log('[bit] ping:', JSON.stringify(ping));
    } catch (e) {
        console.log('[bit] ping 失败:', e.message);
    }

    // 用本地链式入口当代理：driver 只做建环境，不连外网，验证参数能否被接受
    const proxy = config.proxyChain
        ? { host: '127.0.0.1', port: config.proxyChainListenPort }
        : null;

    let id = null;
    try {
        id = await driver.createProfile('probe-' + Date.now().toString(36), proxy);
        console.log('[bit] createProfile OK id =', id);
    } catch (e) {
        console.log('[bit] createProfile 失败:', e.message, e.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : '');
        return;
    }
    try {
        const opened = await driver.openProfile(id);
        console.log('[bit] openProfile OK:', JSON.stringify(opened).slice(0, 200));
        await driver.closeProfile(id).catch(() => {});
    } catch (e) {
        console.log('[bit] openProfile 失败:', e.message, e.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : '');
    }
    try {
        await driver.deleteProfile(id);
        console.log('[bit] deleteProfile OK');
    } catch (e) {
        console.log('[bit] deleteProfile 失败:', e.message);
    }
})();

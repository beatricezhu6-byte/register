/**
 * AdsPower 连通性实测：建环境 → 开窗 → 断连 → 关窗 → 删环境
 * 用法：
 *   set ADS_TOKEN=xxxx && node scripts/_adspower_probe.js
 *   （也从 config.json 的 adspowerApiToken 读）
 */
const config = require('../src/config');
const { createDriver } = require('../src/fingerprintBrowser');

(async () => {
    const token = process.env.ADS_TOKEN || config.adspowerApiToken || '';
    console.log('[adspower] apiBase =', config.adspowerApiBase, '| token =', token ? token.slice(0, 6) + '***' : '(空)');
    const driver = createDriver('adspower', {
        apiBase: config.adspowerApiBase || 'http://127.0.0.1:50325',
        apiToken: token,
        groupId: config.adspowerGroupId || '0',
    });

    try {
        const r = await driver.testConnection();
        console.log('[adspower] testConnection:', JSON.stringify(r));
    } catch (e) {
        console.log('[adspower] testConnection 抛错:', e.message);
    }

    const proxy = config.proxyChain
        ? { host: '127.0.0.1', port: config.proxyChainListenPort, type: 'http' }
        : null;

    let id = null;
    try {
        id = await driver.createProfile('probe-' + Date.now().toString(36), proxy);
        console.log('[adspower] createProfile OK id =', id);
    } catch (e) {
        console.log('[adspower] createProfile 失败:', e.message, e.response ? JSON.stringify(e.response).slice(0, 300) : '');
        return;
    }
    try {
        const opened = await driver.openProfile(id);
        console.log('[adspower] openProfile OK:', JSON.stringify(opened));
        await driver.closeProfile(id).catch(() => {});
    } catch (e) {
        console.log('[adspower] openProfile 失败:', e.message, e.response ? JSON.stringify(e.response).slice(0, 300) : '');
    }
    try {
        await driver.deleteProfile(id);
        console.log('[adspower] deleteProfile OK');
    } catch (e) {
        console.log('[adspower] deleteProfile 失败:', e.message);
    }
})();

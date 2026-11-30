/**
 * 出口 IP 地理检测 + locale/timezone 自动匹配（port 参考包 cloakbrowser geoip 思路）
 *
 * 参考包 CloakBrowser 用 geoip=True 按出口 IP 实际地理自动匹配 timezone/locale/WebRTC；
 * 我们此前写死 America/New_York + en-US，换住宅节点后时区/城市对不上会有细微破绽。
 * 本模块：经代理探测出口 IP 的 geo（多端点回退），映射出 locale / accept-language / IANA 时区。
 */
const axios = require('axios');

const COUNTRY_LOCALE = {
    US: 'en-US', GB: 'en-GB', CA: 'en-CA', AU: 'en-AU', NZ: 'en-NZ', IE: 'en-IE',
    DE: 'de-DE', AT: 'de-AT', CH: 'de-CH', FR: 'fr-FR', BE: 'fr-BE',
    ES: 'es-ES', MX: 'es-MX', AR: 'es-AR', CL: 'es-CL', CO: 'es-CO',
    IT: 'it-IT', NL: 'nl-NL', PT: 'pt-PT', BR: 'pt-BR',
    SE: 'sv-SE', NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI',
    PL: 'pl-PL', CZ: 'cs-CZ', RU: 'ru-RU', UA: 'uk-UA', TR: 'tr-TR',
    JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK',
    SG: 'en-SG', IN: 'en-IN', TH: 'th-TH', VN: 'vi-VN', ID: 'id-ID', MY: 'ms-MY',
    PH: 'en-PH', AE: 'ar-AE', SA: 'ar-SA', IL: 'he-IL', ZA: 'en-ZA',
};

/**
 * 探测出口 IP 地理。
 * @param proxy { host, port, username, password } | null（null=直连）
 * @param opts.timeout 单端点超时秒数
 * @returns { ip, country, region, city, timezone, org } 或 null
 */
async function detectExitGeo(proxy, opts = {}) {
    const config = require('./config');
    const endpoints = (opts.endpoints || config.ipGeoEndpoints || []).slice();
    const timeoutSec = opts.timeout || 6;
    const axiosProxy = proxy && proxy.host ? {
        protocol: 'http',
        host: proxy.host,
        port: parseInt(proxy.port, 10) || 80,
        auth: (proxy.username || proxy.password)
            ? { username: proxy.username || '', password: proxy.password || '' }
            : undefined,
    } : undefined;

    for (const url of endpoints) {
        try {
            const resp = await axios.get(url, {
                proxy: axiosProxy,
                timeout: timeoutSec * 1000,
                headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
            });
            const d = resp.data || {};
            let timezone = d.timezone;
            if (timezone && typeof timezone === 'object') timezone = timezone.id || timezone.name || '';
            const geo = {
                ip: d.ip || d.query || '',
                country: String(d.country || d.country_code || d.countryCode || '').toUpperCase().slice(0, 2),
                region: d.region || d.regionName || '',
                city: d.city || '',
                timezone: timezone || '',
                org: d.org || d.isp || d.as || (d.connection && d.connection.org) || '',
            };
            if (geo.country || geo.timezone) return geo;
        } catch (_) { /* 下一个端点 */ }
    }
    return null;
}

/**
 * geo → { locale, acceptLanguage, timezone }
 * 时区直接用 geo API 返回的 IANA 名；locale 按国家映射（未知国家兜底 en-US）。
 */
function localeForGeo(geo) {
    if (!geo) return {};
    const country = String(geo.country || '').toUpperCase();
    const locale = COUNTRY_LOCALE[country] || 'en-US';
    const base = locale.split('-')[0];
    return {
        locale,
        acceptLanguage: `${locale},${base};q=0.9,en;q=0.8`,
        timezone: geo.timezone || '',
    };
}

module.exports = { detectExitGeo, localeForGeo, COUNTRY_LOCALE };

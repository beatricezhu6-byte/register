/**
 * 信任分级常量（共享层，避免 mailProviders ↔ supplyChain 循环依赖）
 * 铁律①依赖单向：两个上层模块都只向下 require 本文件。
 */
// 邮箱域名信誉分级（0-100）：可信大厂高、临时邮低
const EMAIL_TRUST = {};
['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com',
    'yahoo.com', 'proton.me', 'pm.me', 'gmx.com', 'zoho.com'].forEach((d) => { EMAIL_TRUST[d] = 95; });
['opcinbox.com', 'tempmail.com', 'guerrillamail.com', 'mailinator.com',
    '10minutemail.com', 'trashmail.com'].forEach((d) => { EMAIL_TRUST[d] = 30; });

// 代理出口类型分级
const PROXY_TRUST = { residential: 90, mobile: 95, datacenter: 40, none: 60 };

module.exports = { EMAIL_TRUST, PROXY_TRUST };

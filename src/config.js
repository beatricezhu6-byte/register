const path = require('path');
const fs = require('fs');
const { DEFAULT_PHONE_COUNTRIES, normalizePhoneCountries } = require('./phoneCountryCatalog');

const configPath = path.join(__dirname, '..', 'config.json');
// 打包版 asar 只读：主进程通过 GPT_REGISTER_DATA_DIR 传入 userData，所有相对输出路径落到可写目录
const dataDirFromEnv = String(process.env.GPT_REGISTER_DATA_DIR || '').trim();
const rootDir = dataDirFromEnv ? path.resolve(dataDirFromEnv) : path.join(__dirname, '..');

function readJsonConfig(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
        return {};
    }

    try {
        const content = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(content);
    } catch (error) {
        console.error(`[Config] 解析配置文件失败: ${filePath} -> ${error.message}`);
        return {};
    }
}

function resolveProfileConfigPath() {
    const explicitFile = String(process.env.CONFIG_FILE || '').trim();
    if (explicitFile) {
        return path.isAbsolute(explicitFile)
            ? explicitFile
            : path.resolve(rootDir, explicitFile);
    }

    const profile = String(process.env.CONFIG_PROFILE || '').trim();
    if (profile) {
        return path.join(rootDir, `config.${profile}.json`);
    }

    if (process.platform === 'darwin') {
        return path.join(rootDir, 'config.local.json');
    }
    if (process.platform === 'linux') {
        return path.join(rootDir, 'config.server.json');
    }
    return '';
}

function parseBoolean(value, defaultValue) {
    if (value === undefined || value === null || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
    return defaultValue;
}

function parseProxyUrl(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return null;
    try {
        const url = new URL(raw);
        if (!url.hostname) return null;
        const defaultPort = url.protocol === 'https:' ? 443 : 80;
        return {
            host: url.hostname,
            port: parseInt(url.port, 10) || defaultPort,
            username: decodeURIComponent(url.username || ''),
            password: decodeURIComponent(url.password || ''),
        };
    } catch (error) {
        return null;
    }
}

function normalizeMailDomains(domains, fallback = '') {
    const list = Array.isArray(domains) ? domains : [];
    const normalized = list
        .map(item => String(item || '').trim().replace(/^@/, ''))
        .filter(Boolean);

    if (normalized.length > 0) return normalized;

    const single = String(fallback || '').trim().replace(/^@/, '');
    return single ? [single] : [];
}

function resolveProjectPath(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    return path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
}

// 读取配置文件：基础 config.json + 环境覆盖文件
function loadConfig() {
    const baseConfig = readJsonConfig(configPath);
    const profileConfigPath = resolveProfileConfigPath();
    const profileConfig = profileConfigPath ? readJsonConfig(profileConfigPath) : {};

    if (profileConfigPath && fs.existsSync(profileConfigPath)) {
        console.log(`[Config] 使用覆盖配置: ${profileConfigPath}`);
    }

    if (!fs.existsSync(configPath) && (!profileConfigPath || !fs.existsSync(profileConfigPath))) {
        console.error(`[Config] 未找到可用配置文件: ${configPath}`);
    }

    return {
        ...baseConfig,
        ...profileConfig,
    };
}

const config = loadConfig();
const envProxy = parseProxyUrl(
    process.env.HTTPS_PROXY
    || process.env.HTTP_PROXY
    || process.env.ALL_PROXY
    || process.env.https_proxy
    || process.env.http_proxy
    || process.env.all_proxy
);
const phoneCountries = normalizePhoneCountries(
    Array.isArray(config.phoneCountries) && config.phoneCountries.length > 0
        ? config.phoneCountries
        : DEFAULT_PHONE_COUNTRIES
);
const mailDomains = normalizeMailDomains(config.mailDomains, config.mailDomain);\nconst defaultChromePath = process.platform === 'win32'\n    ? path.join(process.env.PROGRAMFILES || 'C:\\\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')\n    : 'google-chrome-stable';

module.exports = {
    // 接码服务商（herosms | nexsms | grizzly）与各平台凭据
    smsProvider: ['nexsms', 'grizzly'].includes(String(config.smsProvider || '').toLowerCase())
        ? String(config.smsProvider).toLowerCase()
        : 'herosms',
    heroSmsApiKey: config.heroSmsApiKey,
    heroSmsService: config.heroSmsService || 'dr',
    heroSmsCountry: parseInt(config.heroSmsCountry, 10) || 16,
    heroSmsPromptCountrySelection: parseBoolean(config.heroSmsPromptCountrySelection, true),
    heroSmsCountryTopN: parseInt(config.heroSmsCountryTopN, 10) || 10,
    nexSmsApiKey: config.nexSmsApiKey,
    nexSmsService: config.nexSmsService || 'dr',
    grizzlySmsApiKey: config.grizzlySmsApiKey,
    grizzlySmsService: config.grizzlySmsService || 'dr',

    // Cloudflare 临时邮箱
    mailBaseUrl: config.mailBaseUrl || '',
    mailAdminPassword: config.mailAdminPassword,
    mailSitePassword: config.mailSitePassword || '',
    mailDomain: mailDomains[0] || '',
    mailDomains,
    mailProvider: config.mailProvider || 'cloud-mail', // cloud-mail | legacy | auto
    mailAdminEmail: config.mailAdminEmail || '',
    mailAdminToken: config.mailAdminToken || '',
    mailUserType: parseInt(config.mailUserType, 10) || 1,

    // Outlook 邮箱池
    outlookPoolFile: config.outlookPoolFile || 'outlook-accounts.json',
    outlookUseProxy: config.outlookUseProxy !== false,

    // 可信邮箱多源调度（port 参考包机制：默认 outlook、不用 opcinbox）
    // 逗号分隔多来源按顺序兜底: "outlook,imap,cloudflare_domain"
    emailSource: config.emailSource || 'outlook',
    outlookFetchMode: config.outlookFetchMode || 'auto', // auto | graph | imap
    otpPollInterval: parseInt(config.otpPollInterval, 10) || 2,
    otpMaxWait: parseInt(config.otpMaxWait, 10) || 360, // Meta 发码偶发延迟 2-3 分钟
    otpSettleSeconds: parseInt(config.otpSettleSeconds, 10) || 2,
    // Cloudflare 域名邮箱（域名收信转发到 QQ 邮箱，IMAP 取码）
    emailDomain: config.emailDomain || '',
    qqImapServer: config.qqImapServer || 'imap.qq.com',
    qqImapPort: parseInt(config.qqImapPort, 10) || 993,
    qqImapEmail: config.qqImapEmail || '',
    qqImapPassword: config.qqImapPassword || '',

    // GeoIP 自动匹配：按出口 IP 实际地理设 locale/timezone（替代写死 America/New_York）
    museGeoIp: config.museGeoIp !== false,
    ipGeoEndpoints: Array.isArray(config.ipGeoEndpoints) && config.ipGeoEndpoints.length > 0
        ? config.ipGeoEndpoints
        : ['https://ipinfo.io/json', 'https://api.ip.sb/geoip', 'http://ip-api.com/json/'],

    // 代理
    proxyHost: config.proxyHost || envProxy?.host || '',
    proxyPort: parseInt(config.proxyPort, 10) || envProxy?.port || 0,
    proxyUsername: config.proxyUsername || envProxy?.username || '',
    proxyPassword: config.proxyPassword || envProxy?.password || '',

    // 链式代理：本机起 HTTP 代理，先经上游(如 Clash)再连目标代理(如 Cliproxy)，绕大陆源 IP 限制
    // 开启后浏览器/邮箱统一走 127.0.0.1:proxyChainListenPort，由本地代理内部串联 上游→目标
    proxyChain: parseBoolean(config.proxyChain, false),
    proxyChainListenPort: parseInt(config.proxyChainListenPort, 10) || 8899,
    proxyUpstreamHost: config.proxyUpstreamHost || '',
    proxyUpstreamPort: parseInt(config.proxyUpstreamPort, 10) || 0,
    proxyUpstreamType: parseInt(config.proxyUpstreamType, 10) || 5,
    // 粘性会话：CliProxy 默认账号是「每请求换 IP」，注册多步流程会因 IP 漂移被 Meta 拒；
    // 开启后自动拼 -sid-<唯一标识>-t-<分钟>，整轮流程固定同一个出口 IP
    proxyStickySession: parseBoolean(config.proxyStickySession, true),
    proxyStickyMinutes: parseInt(config.proxyStickyMinutes, 10) || 15,
    proxyStickySid: config.proxyStickySid || '',

    // OAuth
    oauthClientId: config.oauthClientId || 'app_EMoamEEZ73f0CkXaXp7hrann',
    oauthRedirectPort: parseInt(config.oauthRedirectPort, 10) || 1455,
    tokenOutputDir: config.tokenOutputDir || '',
    tokenOutputDirs: Array.isArray(config.tokenOutputDirs)
        ? config.tokenOutputDirs.filter(Boolean)
        : [],

    // 浏览器
    useChrome: config.useChrome !== false,
    chromePath: config.chromePath || defaultChromePath,
    browserUserDataDir: resolveProjectPath(config.browserUserDataDir || ''),
    browserIncognito: parseBoolean(config.browserIncognito, true),
    browserClearChatGptSession: parseBoolean(config.browserClearChatGptSession, false),

    // 手机国家
    phoneCountryCode: String(config.phoneCountryCode || 'GB').trim().toUpperCase(),
    phoneCountries,

    // Muse 邀请码（注册成功后自动兑换；想填哪个填哪个：命令行/UI 指定 > 码池轮换 > 单码，全空则跳过）
    museInviteCode: String(config.museInviteCode || '').trim().replace(/\s+/g, '').toUpperCase(),
    museInviteCodes: [...new Set((Array.isArray(config.museInviteCodes) ? config.museInviteCodes : [])
        .map(c => String(c || '').trim().replace(/\s+/g, '').toUpperCase())
        .filter(Boolean))],

    // 代理轮换（本机 Clash 多节点，一号一节点；museRotateProxy 必须显式 true 才启用，避免误开）
    museRotateProxy: config.museRotateProxy === true,
    museProxyGroup: config.museProxyGroup || '',
    museClashConfigDir: config.museClashConfigDir || '',
    museProxyNodes: Array.isArray(config.museProxyNodes) ? config.museProxyNodes : [],

    // 浏览器驱动：local=本机 Chrome 直开；roxy/adspower/bit=指纹浏览器 API（一号一 profile 绑代理跑完删）
    // attach=接管「已经手动打开」的指纹浏览器（读 DevToolsActivePort 走 CDP，不需要商家 API）
    museDriver: ['local', 'roxy', 'adspower', 'bit', 'attach'].includes(String(config.museDriver || '').toLowerCase())
        ? String(config.museDriver).toLowerCase()
        : 'local',
    // 接管模式下固定连哪个 CDP 端口；0=自动挑最近打开的那个环境
    museAttachPort: parseInt(config.museAttachPort, 10) || 0,
    // 手动验证码模式：用真实邮箱注册，码由人手动输入（配合 --email=xxx --otp=manual）
    museManualOtp: parseBoolean(config.museManualOtp, false),
    fingerprintOs: ['Windows', 'macOS', 'Android'].includes(String(config.fingerprintOs || ''))
        ? String(config.fingerprintOs)
        : '',

    // RoxyBrowser 指纹浏览器（本地 API）
    roxyApiBase: config.roxyApiBase || 'http://127.0.0.1:50100',
    roxyApiToken: config.roxyApiToken || '',
    roxyWorkspaceId: config.roxyWorkspaceId || '',
    roxyProjectId: config.roxyProjectId || '',
    roxyDeleteAfterRun: parseBoolean(config.roxyDeleteAfterRun, true),

    // AdsPower 指纹浏览器（本地 API）
    adspowerApiBase: config.adspowerApiBase || 'http://127.0.0.1:50325',
    adspowerApiToken: config.adspowerApiToken || '',
    adspowerGroupId: config.adspowerGroupId || '0',
    adspowerDeleteAfterRun: parseBoolean(config.adspowerDeleteAfterRun, true),

    // 比特浏览器（本地 API）
    bitApiBase: config.bitApiBase || 'http://127.0.0.1:54345',
    bitApiToken: config.bitApiToken || '',
    bitDeleteAfterRun: parseBoolean(config.bitDeleteAfterRun, true),
};

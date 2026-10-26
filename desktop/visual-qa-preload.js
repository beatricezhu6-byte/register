const { contextBridge } = require('electron');

let summary = {
  projectRoot: 'D:/Codex/projects/gpt_register-workcopy',
  configPath: 'D:/Codex/projects/gpt_register-workcopy/config.json',
  config: {
    smsProvider: 'herosms',
    heroSmsApiKey: 'cb699ec0216A305785Af93b105dfdeed',
    heroSmsService: 'dr',
    nexSmsApiKey: 'PXFCFQUvGkJlJGkS',
    nexSmsService: 'dr',
    grizzlySmsApiKey: 'b3767a6cc64ce787916c51edd3272212',
    grizzlySmsService: 'dr',
    targetTokenCount: 1,
    museInviteCode: 'VYVVGK',
    museInviteCodes: ['VYVVGK', 'H8MB3S'],
  },
  issues: [],
  counts: { accounts: 3, usernames: 2, tokens: 1 },
  isRunning: false,
  logs: [],
};
let smsOverview = {
  ok: true,
  provider: 'herosms',
  providerLabel: 'HeroSMS',
  balance: 1.96,
  service: 'dr',
  countryCount: 5,
  countries: [
    { heroSmsCountry: 4, nameZh: '菲律宾', dialCode: '63', price: 0.0622, count: 651098 },
    { heroSmsCountry: 6, nameZh: '印度尼西亚', dialCode: '62', price: 0.1207, count: 591828 },
    { heroSmsCountry: 41, nameZh: '喀麦隆', dialCode: '237', price: 0.1388, count: 3670 },
    { heroSmsCountry: 73, nameZh: '巴西', dialCode: '55', price: 0.1409, count: 951175 },
    { heroSmsCountry: 117, nameZh: '葡萄牙', dialCode: '351', price: 0.1451, count: 1821 },
  ],
  refreshedAt: new Date().toISOString(),
};
const logListeners = new Set();
const stateListeners = new Set();

let cardsState = {
  ok: true,
  stats: { total: 3, available: 1, inUse: 1, exhausted: 0, rejected: 1 },
  cards: [
    { id: 'card_qa1', brand: 'Visa', last4: '4242', masked: '****4242', expiry: '12/27', name: 'ZHANG SAN', status: 'available', useCount: 2, maxUse: 9, lastError: '', importedAt: new Date(Date.now() - 86400000 * 3).toISOString() },
    { id: 'card_qa2', brand: 'MasterCard', last4: '5100', masked: '****5100', expiry: '06/28', name: 'LI SI', status: 'in_use', useCount: 5, maxUse: 9, lastError: '', importedAt: new Date(Date.now() - 86400000 * 2).toISOString() },
    { id: 'card_qa3', brand: 'Amex', last4: '0005', masked: '****0005', expiry: '03/26', name: 'WANG WU', status: 'rejected', useCount: 1, maxUse: 9, lastError: '卡被拒绝: insufficient funds', importedAt: new Date(Date.now() - 86400000).toISOString() },
  ],
};

contextBridge.exposeInMainWorld('desktopApi', {
  getSummary: async () => summary,
  saveConfig: async (config) => {
    summary = { ...summary, config: { ...summary.config, ...config }, issues: [] };
    return { ok: true, config: summary.config, issues: [] };
  },
  openProjectFolder: async () => ({ ok: true }),
  getSmsOverview: async () => smsOverview,
  resetStats: async () => ({ ok: true, counts: summary.counts }),
  openTokenDir: async () => ({ ok: true }),
  getTokenStatus: async () => ({ ok: true, rows: [], counts: {}, total: 0, refreshedAt: new Date().toISOString() }),
  testMail: async () => ({ ok: true, address: 'desktop@example.com', inboxReachable: true, count: 0 }),
  startRun: async () => ({ ok: true, pid: 12345 }),
  stopRun: async () => ({ ok: true }),
  getCards: async () => cardsState,
  importCards: async () => ({ ok: true, message: '导入完成：新增 1，更新 0，失败 0（每卡上限 9 次）', added: 1, updated: 0, failed: 0, errors: [], stats: cardsState.stats, cards: cardsState.cards }),
  resetCard: async () => ({ ok: true, message: '已恢复 ****5100 为可用', stats: cardsState.stats, cards: cardsState.cards }),
  pickCardFile: async () => ({ ok: false, canceled: true }),
  saveInviteCodes: async (codes) => {
    const list = [...new Set((Array.isArray(codes) ? codes : []).map(c => String(c || '').trim().replace(/\s+/g, '').toUpperCase()).filter(Boolean))];
    summary = { ...summary, config: { ...summary.config, museInviteCodes: list } };
    return { ok: true, codes: list };
  },
  onRuntimeLog: (callback) => {
    logListeners.add(callback);
    return () => logListeners.delete(callback);
  },
  onRuntimeState: (callback) => {
    stateListeners.add(callback);
    return () => stateListeners.delete(callback);
  },
});

contextBridge.exposeInMainWorld('__visualQaSetData', (nextSummary, nextSmsOverview) => {
  summary = nextSummary;
  smsOverview = nextSmsOverview;
});


'use strict';

/* ===========================================================================
   应用分类与友好名解析（移植自 MyTimeManager CoreAppClassifier.cs）
   ===========================================================================
   规则顺序有意义：先命中先返回，兜底为 Other。
   length <= 4 的关键字只做全等匹配，避免 "et" 误伤 "netease" 或 "qq" 抢走 "qqmusic"。
   =========================================================================== */

const GAME_KEYS = [
  'steam', 'epicgames', 'origin', 'eaapp', 'eadesktop', 'battle.net', 'ubisoftconnect',
  'minecraft', 'javaw', 'java', 'bfv', 'leagueclient', 'valorant', 'genshin', 'yuanshen',
  'starrail', 'wegame', 'gamingservices',
];

const BROWSER_KEYS = [
  'msedge', 'chrome', 'firefox', 'opera', 'brave', 'vivaldi', 'qqbrowser',
  '360se', '360chrome', 'sogouexplorer', 'quark', 'liebao', 'maxthon',
];

const DEVELOPMENT_KEYS = [
  'devenv', 'idea64', 'pycharm', 'webstorm', 'clion', 'rider', 'goland',
  'studio64', 'datagrip', 'sublime_text', 'notepad++', 'windowsterminal',
  'code', 'antigravity', 'cmd', 'powershell', 'pwsh', 'git', 'python', 'node',
  'dotnet', 'docker', 'postman', 'navicat', 'dbeaver', 'ssms', 'xshell',
];

const OFFICE_KEYS = [
  'winword', 'excel', 'powerpnt', 'outlook', 'onenote', 'wps', 'wpspdf', 'et', 'wpp',
  'notepad', 'acrobat', 'acrord32', 'foxitreader', 'sumatrapdf', 'typora', 'obsidian',
];

// Media 放在 Communication 之前（遵循 MyTimeManager 口径）
const MEDIA_KEYS = [
  'spotify', 'cloudmusic', 'qqmusic', 'kugou', 'potplayer', 'vlc', 'mpc-hc',
  'bilibili', 'iqiyi', 'youku', 'douyin', 'tiktok',
];

const COMMUNICATION_KEYS = [
  'qq', 'tim', 'wechat', 'weixin', 'dingtalk', 'feishu', 'lark', 'telegram',
  'discord', 'slack', 'teams', 'ttvoice', 'yy',
];

const SYSTEM_KEYS = [
  'explorer', 'taskmgr', 'systemsettings', 'applicationframehost', 'searchhost',
  'shellexperiencehost', 'shellhost', 'lockapp', 'sihost', 'ctfmon',
];

const CATEGORY_META = {
  Game: { key: 'Game', label: '游戏', color: '#E2765F' },
  Browser: { key: 'Browser', label: '浏览器', color: '#4C9FE0' },
  Development: { key: 'Development', label: '开发', color: '#4FC3DF' },
  Office: { key: 'Office', label: '办公', color: '#E2B962' },
  Communication: { key: 'Communication', label: '通讯', color: '#58C48C' },
  Media: { key: 'Media', label: '影音', color: '#C57BDB' },
  System: { key: 'System', label: '系统', color: '#8CA3B9' },
  Other: { key: 'Other', label: '其他', color: '#6B8299' },
};

const FRIENDLY_NAMES = {
  'msedge.exe': 'Microsoft Edge',
  'chrome.exe': 'Google Chrome',
  'firefox.exe': 'Mozilla Firefox',
  'pcl.exe': 'PCL',
  'devenv.exe': 'Visual Studio',
  'code.exe': 'Visual Studio Code',
  'explorer.exe': '文件资源管理器',
  'applicationframehost.exe': '系统应用窗口',
  'searchhost.exe': 'Windows 搜索',
  'startmenuexperiencehost.exe': '开始菜单',
  'shellexperiencehost.exe': '系统界面',
  'shellhost.exe': '系统界面外壳',
  'textinputhost.exe': '输入法窗口',
  'taskmgr.exe': '任务管理器',
  'mstsc.exe': '远程桌面',
  'regedit.exe': '注册表编辑器',
  'notepad.exe': '记事本',
  'calc.exe': '计算器',
  'cmd.exe': '命令提示符',
  'powershell.exe': 'PowerShell',
  'windowsterminal.exe': 'Windows 终端',
  'dwm.exe': '桌面窗口管理器',
  'lockapp.exe': '锁屏',
  'weixin.exe': '微信',
  'wechat.exe': '微信',
  'qq.exe': 'QQ',
  'wpspdf.exe': 'WPS PDF',
  'wps.exe': 'WPS Office',
};

function matches(name, keys) {
  for (const key of keys) {
    if (key.length <= 4) {
      if (name === key) return true;
    } else if (name.includes(key)) {
      return true;
    }
  }
  return false;
}

function classify(processName) {
  if (!processName || !String(processName).trim()) return 'Other';
  const name = String(processName).trim().toLowerCase().replace(/\.exe$/i, '');
  if (matches(name, GAME_KEYS)) return 'Game';
  if (matches(name, BROWSER_KEYS)) return 'Browser';
  if (matches(name, DEVELOPMENT_KEYS)) return 'Development';
  if (matches(name, MEDIA_KEYS)) return 'Media';
  if (matches(name, COMMUNICATION_KEYS)) return 'Communication';
  if (matches(name, OFFICE_KEYS)) return 'Office';
  if (matches(name, SYSTEM_KEYS)) return 'System';
  return 'Other';
}

function toDisplayCategory(category) {
  const meta = CATEGORY_META[category];
  if (meta) return meta.label;
  return category ? String(category) : '未分类';
}

function categoryMeta(category) {
  return CATEGORY_META[category] || CATEGORY_META.Other;
}

function isDesktopShellNoise(processName, windowTitle) {
  if (String(processName || '').trim().toLowerCase().replace(/\.exe$/i, '') !== 'explorer') return false;
  const t = String(windowTitle || '').trim();
  if (!t) return true;
  const low = t.toLowerCase();
  return low === 'program manager' || t === '桌面' || low.includes('系统托盘溢出窗口');
}

function friendlyName(exeName) {
  const k = String(exeName || '').trim().toLowerCase();
  return FRIENDLY_NAMES[k] || null;
}

function isBrowser(exeName, processName) {
  const exe = String(exeName || '').trim().toLowerCase();
  const proc = String(processName || '').trim().toLowerCase().replace(/\.exe$/i, '');
  return exe.includes('msedge')
    || exe.includes('chrome')
    || exe.includes('firefox')
    || exe.includes('browser')
    || exe.includes('brave')
    || exe.includes('opera')
    || exe.includes('vivaldi')
    || proc.includes('edge')
    || proc.includes('chrome')
    || proc.includes('firefox')
    || proc.includes('browser');
}

function extractWebsite(windowTitle) {
  const t = String(windowTitle || '').trim();
  if (!t) return '';
  const idx = t.indexOf(' - ');
  return (idx >= 0 ? t.slice(0, idx) : t).trim();
}

function resolveDisplayName({ processName, exeName, productName, fileDescription }) {
  const exe = String(exeName || (processName ? `${processName}.exe` : '')).trim().toLowerCase();
  const hit = friendlyName(exe);
  if (hit) return hit;
  const prod = String(productName || '').trim();
  const desc = String(fileDescription || '').trim();
  const genericProduct = /operating system/i.test(prod) || /^microsoft® windows®$/i.test(prod);
  const picked = genericProduct ? desc : (prod || desc);
  return picked || String(processName || 'unknown');
}

module.exports = {
  CATEGORY_META,
  classify,
  toDisplayCategory,
  categoryMeta,
  isDesktopShellNoise,
  friendlyName,
  isBrowser,
  extractWebsite,
  resolveDisplayName,
};

'use strict';

const { app, BrowserWindow, ipcMain, screen, powerMonitor } = require('electron');
const path = require('path');
const url = require('url');
const fs = require('fs');
const dbLocate = require('./db-locate');
const stats = require('./stats');
const il = require('./instance-lock');
const quiet = require('./quiet');
const { createFullScreenController } = require('./fullscreen');
const { FocusTimer } = require('./focus-timer');
const { UsageTracker } = require('./usage-tracker');
const { createTray } = require('./tray');
const { parseFlags, formatProblems } = require('./cli-flags');
const { createDbService } = require('./main-db');
const { registerIpcHandlers } = require('./main-ipc');
const { createLifecycleController } = require('./main-lifecycle');
const selfTest = require('./main-selftest');

/* Windows Toast 通知必须有有效的 AppUserModelID，否则可能静默不显示。 */
const APP_USER_MODEL_ID = 'WhaleGirl.StudyAssistant';
try { app.setAppUserModelId(APP_USER_MODEL_ID); } catch { /* 非 Windows 忽略 */ }

/** 异步通过 reg.exe 把 AUMID 注册进注册表（不阻塞冷启动，避免 PowerShell 缺冒号写成本地目录）。 */
function registerAppUserModelId(log) {
  if (process.platform !== 'win32') return;
  try {
    const { execFile } = require('node:child_process');
    const icoPath = path.join(__dirname, 'assets', 'brand', 'app-icon.ico');
    const key = 'HKCU\\Software\\Classes\\AppUserModelId\\' + APP_USER_MODEL_ID;
    execFile('reg.exe', ['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', '小督', '/f'], { windowsHide: true }, (err1) => {
      if (err1) {
        if (log) log('[aumid] 注册 DisplayName 失败（不影响使用）：' + err1.message);
        return;
      }
      execFile('reg.exe', ['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', icoPath, '/f'], { windowsHide: true }, (err2) => {
        if (err2) {
          if (log) log('[aumid] 注册 IconUri 失败（不影响使用）：' + err2.message);
          return;
        }
        if (log) log('[aumid] 已注册 ' + APP_USER_MODEL_ID + ' icon=' + icoPath);
      });
    });
  } catch (e) {
    if (log) log('[aumid] 注册失败（不影响使用）：' + e.message);
  }
}

const FLAGS = parseFlags(process.argv.slice(1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (FLAGS['user-data-dir']) {
  try { app.setPath('userData', path.resolve(String(FLAGS['user-data-dir']))); } catch { /* 忽略 */ }
}

const IS_SHORTLIVED_SELFTEST = !!(FLAGS.probe || FLAGS.shot || FLAGS['shot-all'] || FLAGS['boot-report']
  || FLAGS['popup-selftest'] || FLAGS['popup-render-test'] || FLAGS['tray-quit-selftest'] || FLAGS['respawn-selftest']);
const USE_GUI_SINGLE_LOCK = !FLAGS.hidden && !FLAGS['no-takeover'] && !FLAGS['lock-suffix'] && !IS_SHORTLIVED_SELFTEST;

let singleLockRejected = false;
if (USE_GUI_SINGLE_LOCK) {
  const gotSingle = app.requestSingleInstanceLock({ lockSuffix: FLAGS['lock-suffix'] || '' });
  if (!gotSingle) {
    singleLockRejected = true;
    app.exit(0);
  }
}

let invalidFlags = false;
if (FLAGS.__problems && FLAGS.__problems.length) {
  invalidFlags = true;
  const msg = formatProblems(FLAGS.__problems);
  process.stderr.write(msg + '\n');
  try {
    fs.mkdirSync(path.join(__dirname, '_evidence'), { recursive: true });
    fs.writeFileSync(path.join(__dirname, '_evidence', 'flag-error.txt'), msg + '\n', 'utf8');
  } catch { /* 忽略 */ }
  app.whenReady().then(() => { app.exit(2); });
}

const HIDDEN_MODE = FLAGS.hidden === true;
const ALLOW_REAL_WRITE = FLAGS['allow-real-write'] === true;

const DECIDE_VALID = new Set(['off', 'rule', 'agent']);
const DECIDE_RAW = FLAGS.decide === undefined ? 'off' : String(FLAGS.decide).toLowerCase();
if (!DECIDE_VALID.has(DECIDE_RAW)) {
  invalidFlags = true;
  const msg = '[启动参数错误] --decide 只接受 off|rule|agent，收到的是 "' + FLAGS.decide + '"';
  process.stderr.write(msg + '\n');
  try {
    fs.mkdirSync(path.join(__dirname, '_evidence'), { recursive: true });
    fs.writeFileSync(path.join(__dirname, '_evidence', 'flag-error.txt'), msg + '\n', 'utf8');
  } catch { /* 忽略 */ }
  app.whenReady().then(() => { app.exit(2); });
}

const DECIDE_MODE = DECIDE_RAW;
const AGENT_BASE_URL = String(FLAGS['agent-base-url'] || process.env.WG_AGENT_BASE_URL || 'http://127.0.0.1:8000/v1');
const AGENT_MODEL = String(FLAGS['agent-model'] || process.env.WG_AGENT_MODEL || 'nexent');
const AGENT_API_KEY = String(process.env.WG_AGENT_API_KEY || '');
const AGENT_TIMEOUT_MS = Number(FLAGS['agent-timeout-ms'] || process.env.WG_AGENT_TIMEOUT_MS || 3000);
const AW_URL = String(FLAGS['aw-url'] || process.env.WG_AW_URL || 'http://127.0.0.1:5600');
const HEARTBEAT_PATH = FLAGS.heartbeat ? path.resolve(String(FLAGS.heartbeat)) : null;
const TICK_SECONDS = Number(FLAGS['tick-seconds']) > 0 ? Number(FLAGS['tick-seconds']) : 20;
const EXIT_AFTER_SEC = Number(FLAGS['exit-after']) > 0 ? Number(FLAGS['exit-after']) : 0;
if (FLAGS.db) dbLocate.setCliDbPath(String(FLAGS.db));

const NO_POPUP = FLAGS['no-popup'] === true;
const LOCK_SUFFIX = FLAGS['lock-suffix'] ? String(FLAGS['lock-suffix']) : '';
const NO_TAKEOVER = FLAGS['no-takeover'] === true;
const RESPAWN_HIDDEN = FLAGS['respawn-hidden'] ? String(FLAGS['respawn-hidden']) : null;
const AUTO_EXIT_MS = Number(FLAGS['auto-exit-ms']) > 0 ? Number(FLAGS['auto-exit-ms']) : 0;
const NO_TRAY = FLAGS['no-tray'] === true || !!FLAGS.probe || !!FLAGS.shot
  || !!FLAGS['shot-all'] || !!FLAGS['boot-report'];

const BOOT = { processStart: Date.now(), locateMs: null, openMs: null, totalDbMs: null, readyMs: null };

const heartbeatRotator = HEARTBEAT_PATH
  ? require('./heartbeat-log').makeThrottledRotator(HEARTBEAT_PATH)
  : null;

function heartbeat(line) {
  if (!HEARTBEAT_PATH) return;
  try {
    fs.mkdirSync(path.dirname(HEARTBEAT_PATH), { recursive: true });
    if (heartbeatRotator) {
      const r = heartbeatRotator();
      if (r && r.rotated) {
        fs.appendFileSync(HEARTBEAT_PATH, `${new Date().toTimeString().slice(0, 8)} [sys] 心跳已轮转 → ${path.basename(r.to)}\r\n`, 'utf8');
      }
    }
    fs.appendFileSync(HEARTBEAT_PATH,
      `${new Date().toTimeString().slice(0, 8)} [${HIDDEN_MODE ? 'hidden' : 'gui'}] ${line}\r\n`, 'utf8');
  } catch { /* 心跳失败不能影响主流程 */ }
}

const dbService = createDbService({
  rootDir: __dirname,
  allowRealWrite: ALLOW_REAL_WRITE,
  heartbeat,
  bootMetrics: BOOT,
});

const lifecycle = createLifecycleController({
  rootDir: __dirname,
  app,
  flags: FLAGS,
  hiddenMode: HIDDEN_MODE,
  lockSuffix: LOCK_SUFFIX,
  noTakeover: NO_TAKEOVER,
  respawnHiddenPath: RESPAWN_HIDDEN,
  heartbeatPath: HEARTBEAT_PATH,
  heartbeat,
});

let fullScreen = null;
let quietState = quiet.normalize(null, new Date());
let focusService = null;
let focusServiceStarted = false;
let usageTracker = null;
let usageSessionStartMs = null;
let mainWindow = null;
let popup = null;
let popupDepsForTest = null;
let reminderTimer = null;

function broadcastTimer(cause) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const s = focusService ? focusService.timer.status() : null;
    if (s) mainWindow.webContents.send('timer:changed', { cause, status: s });
  } catch { /* 通知失败不影响计时 */ }
}

function startFocusService(role) {
  if (focusServiceStarted) return focusService;
  const dbInfo = dbService.getDbInfo();
  if (!dbInfo.ok || !dbInfo.path) {
    heartbeat('[timer] 库未就绪 → 不启动计时服务');
    return null;
  }
  focusServiceStarted = true;
  const sharedRw = dbService.getRwDb();
  const sharedRo = dbService.getDb();
  const timerCanWrite = !!sharedRw && ALLOW_REAL_WRITE;
  const timer = new FocusTimer({
    dbPath: dbInfo.path,
    db: (timerCanWrite ? sharedRw : sharedRo) || null,
    writable: timerCanWrite,
    allowRealWrite: ALLOW_REAL_WRITE,
    log: (m) => heartbeat(m),
    getTaskTitle: dbService.taskTitleById,
    getToday: () => {
      try { return stats.todayFocus(dbService.loadFocusSessions()); } catch { return { pomodoros: 0, minutes: 0 }; }
    },
    onChange: (info) => {
      broadcastTimer(info && info.cause);
      try { if (focusService && focusService.tray) focusService.tray.refresh(); } catch { /* 忽略 */ }
    },
    onComplete: (info) => {
      dbService.invalidateStatsCache();
      heartbeat(`[timer] 一轮结束：${info.phase} ${info.minutes} 分钟`
        + `（${info.wrote ? '已记入统计' : '未写库'}），下一阶段=${info.nextPhase}`);
      try { if (focusService && focusService.tray) focusService.tray.notifyFinish(info); } catch (e) { heartbeat(`[timer] 通知失败：${e.message}`); }
      broadcastTimer('complete');
      try {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('timer:done', info);
      } catch { /* 忽略 */ }
    },
  });
  focusService = { timer, tray: null };

  const usageStore = dbService.getUsageStore();
  if (usageStore && !IS_SHORTLIVED_SELFTEST && FLAGS['no-tracker'] !== true) {
    const settings = dbService.loadSettings();
    const idleSec = Number(settings.usage_idle_threshold_sec) || 300;
    usageTracker = new UsageTracker({
      storage: usageStore,
      idleThresholdSec: idleSec,
      selfPid: process.pid,
      getSelfPids: () => {
        try {
          return new Set((app.getAppMetrics ? app.getAppMetrics() : []).map((m) => Number(m.pid)).filter((n) => n > 0));
        } catch { return null; }
      },
      log: (m) => heartbeat(m),
      onUpdated: (st) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) {
            mainWindow.webContents.send('usage:updated', st);
          }
        } catch { /* 忽略 */ }
      },
      onStateChanged: (st) => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('usage:state', st);
        } catch { /* 忽略 */ }
        try { if (focusService && focusService.tray) focusService.tray.refresh(); } catch { /* 忽略 */ }
      },
    });
    if (!usageStore.readonly) {
      usageSessionStartMs = Date.now();
      usageTracker.start();
      heartbeat(`[usage] 屏幕用机采集已启动（idleThreshold=${usageTracker.idleThresholdSec}s）`);
    } else {
      heartbeat('[usage] 真库只读模式 → 仅展示历史数据，不开启实时写入采集');
    }
  }

  if (!NO_TRAY) {
    try {
      focusService.tray = createTray({
        timer,
        usageTracker,
        log: (m) => heartbeat(m),
        openMain: () => openMainFromTray(),
        onQuit: () => quitFromTray(),
      });
      heartbeat(`[tray] 托盘计时器已就绪（role=${role}，可写=${timer.writable ? 'yes' : 'no'}）`);
    } catch (e) {
      focusService.tray = null;
      heartbeat(`[tray] 创建失败（计时仍可用）：${e.message}`);
    }
  }
  heartbeat(`[timer] 计时服务启动（role=${role}，库=${dbInfo.path}，可写=${timer.writable ? 'yes' : 'no'}）`);
  return focusService;
}

function openMainFromTray() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.show(); mainWindow.focus(); } catch { /* 忽略 */ }
    return;
  }
  if (!HIDDEN_MODE) return;
  try {
    const { spawn } = require('node:child_process');
    const dbInfo = dbService.getDbInfo();
    const argv = [path.join(__dirname)];
    if (ALLOW_REAL_WRITE) argv.push('--allow-real-write');
    if (dbInfo.path) argv.push(`--db=${dbInfo.path}`);
    if (LOCK_SUFFIX) argv.push(`--lock-suffix=${LOCK_SUFFIX}`);
    if (HEARTBEAT_PATH) argv.push(`--heartbeat=${HEARTBEAT_PATH.replace(/\.log$/, '')}-gui.log`);
    const child = spawn(process.execPath, argv, {
      detached: true, windowsHide: true, stdio: 'ignore', cwd: __dirname,
    });
    child.unref();
    heartbeat(`[tray] 打开小督 → 已拉起 GUI 实例（PID ${child.pid}）`);
  } catch (e) {
    heartbeat(`[tray] 拉起 GUI 失败：${e.message}`);
  }
}

function quitFromTray() {
  try {
    heartbeat('[tray] 用户点「退出小督」→ 整程序退出（不再重拉后台实例）');
    lifecycle.markTrayQuit();
  } catch (e) {
    try { heartbeat(`[tray] 退出前收尾异常：${e.message}`); } catch { /* ignore */ }
  }
  try { app.quit(); } catch (e) { try { heartbeat(`[tray] app.quit 异常：${e.message}`); } catch { /* ignore */ } }
}

function stopFocusService() {
  try {
    if (usageTracker) {
      const fr = usageTracker.stop();
      heartbeat(`[usage] 用机采集已停止（落库 usage=${(fr && fr.usageCount) || 0}）`);
    }
  } catch { /* 忽略 */ }
  usageTracker = null;
  try { if (focusService && focusService.tray) focusService.tray.destroy(); } catch { /* 忽略 */ }
  try { if (focusService && focusService.timer) focusService.timer.close(); } catch { /* 忽略 */ }
  focusService = null;
}

function realPopupDeps() {
  return {
    clipboard: require('electron').clipboard,
    shell: require('electron').shell,
    window: {
      create: (opts) => {
        const w = new BrowserWindow({
          width: opts.width, height: opts.height,
          frame: !!opts.frame, transparent: !!opts.transparent,
          resizable: opts.resizable !== false,
          alwaysOnTop: !!opts.alwaysOnTop, skipTaskbar: !!opts.skipTaskbar,
          show: false, backgroundColor: '#00000000',
          webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
        });
        const qs = new URLSearchParams({
          greeting: String((opts.texts && opts.texts.greeting) || ''),
          message: String((opts.texts && opts.texts.message) || ''),
          hint: String((opts.texts && opts.texts.hint) || ''),
          footer: String((opts.texts && opts.texts.footer) || ''),
          buttonOpen: String((opts.texts && opts.texts.buttonOpen) || '开始计时并关闭'),
          buttonLater: String((opts.texts && opts.texts.buttonLater) || '稍后'),
          timeKey: String(opts.timeKey || ''),
          theme: activeTheme,
        });
        const fileUrl = url.format({
          protocol: 'file',
          slashes: true,
          pathname: path.join(__dirname, 'popup.html'),
          search: '?' + qs.toString(),
        });
        w._diagUrl = fileUrl;
        w._diagTexts = opts.texts;
        heartbeat(`弹窗 loadURL：${fileUrl.slice(0, 160)}`);
        w.loadURL(fileUrl);
        return w;
      },
      show: (w) => { try { w.show(); } catch { /* ignore */ } },
      focus: (w) => { try { w.focus(); } catch { /* ignore */ } },
      setAlwaysOnTop: (w, v) => { try { w.setAlwaysOnTop(v); } catch { /* ignore */ } },
      close: (w) => { try { if (w && !w.isDestroyed()) w.close(); } catch { /* ignore */ } },
      isDestroyed: (w) => { try { return !w || w.isDestroyed(); } catch { return true; } },
      notifyState: (w, state) => {
        try { if (w && !w.isDestroyed()) w.webContents.send('popup:state', state); } catch { /* ignore */ }
      },
    },
    timer: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (h) => clearInterval(h),
    },
  };
}

function ensurePopup() {
  if (popup) return popup;
  const { ReminderPopup } = require('./popup-core');
  const deps = popupDepsForTest || realPopupDeps();
  deps.onEvent = (e) => {
    const d = e.detail || {};
    switch (e.kind) {
      case 'popup.shown': heartbeat(`弹窗 shown（${d.timeKey || ''} reason=${d.reason || '-'} 置顶=是 不占任务栏=是）`); break;
      case 'confirm.accepted': heartbeat(`弹窗按钮 open 已受理（复制模板 + 打开 ${d.url}）`); break;
      case 'confirm.ignored': heartbeat(`弹窗按钮 open 忽略重复点击（${d.reason}）`); break;
      case 'later.accepted': heartbeat(`弹窗按钮 later 已受理（${d.afterMinutes} 分钟后再说）`); break;
      case 'later.ignored': heartbeat(`弹窗按钮 later 忽略重复点击（${d.reason}）`); break;
      case 'clipboard.copied': heartbeat('弹窗：模板已复制到剪贴板'); break;
      case 'browser.opened': heartbeat(`弹窗：已打开 ${d.url}`); break;
      case 'browser.openFailed': heartbeat(`弹窗：打开网页失败 ${d.error}`); break;
      case 'countdown.started': heartbeat(`弹窗倒计时开始：${Math.round((d.ms || 0) / 1000)} 秒后自动关闭`); break;
      case 'countdown.tick': if (d.n % 2 === 0) heartbeat(`弹窗倒计时：剩 ${d.remainingSec} 秒`); break;
      case 'popup.autoClosed': heartbeat('弹窗：倒计时到 0 → 自动关窗'); break;
      case 'popup.closed': heartbeat(`弹窗关闭（${d.reason}）`); break;
      case 'popup.dismissed': heartbeat('弹窗：用户直接关窗（未确认）'); break;
      case 'snooze.set': heartbeat(`弹窗：已设稍后 ${d.afterMinutes} 分钟`); break;
      default: break;
    }
  };
  popup = new ReminderPopup(deps, { countdownMs: 6000 });
  return popup;
}

async function freshStorageIfRequested() {
  if (!FLAGS.fresh) return;
  try {
    await require('electron').session.defaultSession.clearStorageData({
      storages: ['localstorage', 'indexdb', 'cachestorage', 'websql'],
    });
  } catch { /* 忽略 */ }
}

let activeTheme = 'dark';
let activeThemeCssKey = null;

function loadThemeCssByName(rawName) {
  if (!rawName) return null;
  const name = String(rawName).trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    heartbeat(`theme=${name} 非法主题名（仅允许字母/数字/_/-）`);
    return null;
  }
  const themeFile = path.join(__dirname, 'themes', `${name}.css`);
  try {
    if (!fs.existsSync(themeFile)) {
      heartbeat(`theme=${name} 找不到文件：${themeFile}`);
      return null;
    }
    const css = fs.readFileSync(themeFile, 'utf8');
    return { name, css };
  } catch (e) {
    heartbeat(`theme 读取失败：${e.message}`);
    return null;
  }
}

/** 解析启动主题（--theme 命令行参数优先，其次读取设置表 settings.theme，默认 dark）。 */
function resolveInitialTheme() {
  if (FLAGS.theme) {
    const raw = String(FLAGS.theme).trim();
    const low = raw.toLowerCase();
    if (low === 'dark') return { theme: 'dark', payload: null };
    if (low === 'light') return { theme: 'light', payload: loadThemeCssByName('light') };
    return { theme: 'dark', payload: loadThemeCssByName(raw) };
  }
  const saved = String((dbService.loadSettings() || {}).theme || '').trim().toLowerCase();
  if (saved === 'light') return { theme: 'light', payload: loadThemeCssByName('light') };
  return { theme: 'dark', payload: null };
}

async function applyWindowTheme(nextTheme) {
  const target = String(nextTheme || '').trim().toLowerCase() === 'light' ? 'light' : 'dark';
  activeTheme = target;
  if (!mainWindow || mainWindow.isDestroyed()) return target;
  if (target === 'light') {
    if (!activeThemeCssKey) {
      const payload = loadThemeCssByName('light');
      if (payload) activeThemeCssKey = await mainWindow.webContents.insertCSS(payload.css);
    }
  } else if (activeThemeCssKey) {
    try { await mainWindow.webContents.removeInsertedCSS(activeThemeCssKey); } catch { /* 忽略 */ }
    activeThemeCssKey = null;
  }
  try { mainWindow.webContents.send('win:theme-changed', { theme: target }); } catch { /* 忽略 */ }
  return target;
}

function createWindow() {
  let winW = 1080;
  let winH = 700;
  if (FLAGS['window-size']) {
    const m = /^(\d+)x(\d+)$/.exec(String(FLAGS['window-size']));
    if (m) { winW = Number(m[1]); winH = Number(m[2]); }
  }
  let fsBounds = null;
  if (FLAGS.fullscreen) {
    try {
      const scr = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || screen.getPrimaryDisplay();
      fsBounds = scr.workArea;
    } catch { /* screen 不可用时退化为普通窗口 */ }
  }
  mainWindow = new BrowserWindow({
    width: fsBounds ? fsBounds.width : winW,
    height: fsBounds ? fsBounds.height : winH,
    x: fsBounds ? fsBounds.x : undefined,
    y: fsBounds ? fsBounds.y : undefined,
    minWidth: 860,
    minHeight: 580,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    show: false,
    icon: path.join(__dirname, 'assets', 'brand', 'app-icon.png'),
    fullscreen: !!FLAGS.fullscreen,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const initial = resolveInitialTheme();
  activeTheme = initial.theme;
  activeThemeCssKey = null;
  const themePayload = initial.payload;
  let themeInjectPromise = null;
  if (themePayload) {
    mainWindow.webContents.once('dom-ready', () => {
      themeInjectPromise = mainWindow.webContents.insertCSS(themePayload.css)
        .then((key) => {
          activeThemeCssKey = key;
          heartbeat(`theme=${themePayload.name} 已在首帧前注入（${(themePayload.css.length / 1024).toFixed(1)} KB）`);
        })
        .catch((e) => heartbeat(`theme 注入失败：${e.message}`));
    });
  }

  mainWindow.loadFile('index.html');

  try {
    mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      if (level < 2) return;
      try {
        heartbeat(`[renderer] ${message} (${String(sourceId).replace(/^.*[\\/]/, '')}:${line})`);
      } catch { /* ignore */ }
    });
    mainWindow.webContents.on('preload-error', (_e, _p, err) => {
      try { heartbeat('[renderer] preload 失败：' + err.message); } catch { /* ignore */ }
    });
    mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
      try { heartbeat(`[renderer] 页面加载失败 ${code} ${desc}`); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }

  if (FLAGS.visible) {
    mainWindow.once('ready-to-show', () => { try { mainWindow.show(); } catch { /* 忽略 */ } });
    try { mainWindow.show(); } catch { /* 忽略 */ }
    mainWindow.webContents.once('did-finish-load', () => { try { mainWindow.show(); } catch { /* 忽略 */ } });
    setTimeout(() => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show(); } catch { /* 忽略 */ } }, 260);
  }

  const pingDayCheck = () => {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:day-check'); } catch { /* 忽略 */ }
  };
  const pushFs = () => { try { fullScreen && fullScreen.push(); } catch { /* 忽略 */ } };
  mainWindow.on('enter-full-screen', pushFs);
  mainWindow.on('leave-full-screen', pushFs);
  mainWindow.on('resize', pushFs);
  mainWindow.on('show', pingDayCheck);

  mainWindow.once('ready-to-show', async () => {
    // 若开启主题覆盖，确保 CSS 已注入后再 show()，消除暗→亮闪屏
    if (themeInjectPromise) {
      try { await themeInjectPromise; } catch { /* 忽略 */ }
    } else if (themePayload && !activeThemeCssKey) {
      try {
        activeThemeCssKey = await mainWindow.webContents.insertCSS(themePayload.css);
        heartbeat(`theme=${themePayload.name} 已注入（${(themePayload.css.length / 1024).toFixed(1)} KB，仅本窗口）`);
      } catch (e) {
        heartbeat(`theme 注入失败：${e.message}`);
      }
    }

    mainWindow.show();
    BOOT.firstShowMs = Date.now() - BOOT.processStart;
    const dbInfo = dbService.getDbInfo();

    if (FLAGS['boot-report']) {
      selfTest.writeBootReport({ flags: FLAGS, bootMetrics: BOOT, app });
      return;
    }
    if (FLAGS.probe) {
      await selfTest.runProbeMode({ flags: FLAGS, mainWindow, dbInfo, app });
      return;
    }
    if (FLAGS['shot-all']) {
      await selfTest.runShotAllMode({ flags: FLAGS, mainWindow, dbInfo, app });
      return;
    }
    if (FLAGS.shot) {
      await selfTest.runShotMode({ flags: FLAGS, mainWindow, heartbeat, app });
      return;
    }

    mainWindow.focus();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

registerIpcHandlers({
  ipcMain,
  dbService,
  getMainWindow: () => mainWindow,
  getFocusService: () => focusService,
  getUsageTracker: () => usageTracker,
  getUsageSessionStartMs: () => usageSessionStartMs,
  getPopup: () => popup,
  getQuietState: () => quietState,
  setQuietState: (s) => { quietState = s; },
  quietFromRaw: (raw) => quiet.normalize(raw, new Date()),
  quietUntilLabel: (st) => quiet.untilLabel(st),
  allowRealWrite: ALLOW_REAL_WRITE,
  bootMetrics: BOOT,
  heartbeat,
  getTheme: () => activeTheme,
  setTheme: async (nextTheme) => {
    const target = String(nextTheme || '').trim().toLowerCase() === 'light' ? 'light' : 'dark';
    const saved = dbService.setSetting('theme', target);
    const applied = await applyWindowTheme(target);
    heartbeat(`[theme] 切换外观：${applied}（落库=${saved.ok ? 'sqlite' : saved.code}）`);
    return {
      ok: true,
      theme: applied,
      persisted: !!saved.ok,
      reason: saved.ok ? null : saved.code,
      message: saved.message || null,
    };
  },
});

function startReminderLoop(opts = {}) {
  const { ReminderScheduler, createScheduleState } = require('./reminder-schedule');
  const { resolvePopupText } = require('./popup-texts');
  const noPopup = opts.noPopup !== undefined ? opts.noPopup : NO_POPUP;
  const popupOverride = opts.popup || null;
  let tickNo = 0;
  let sched = null;

  const scheduleState = opts.scheduleState || createScheduleState();
  const toleranceMinutes = opts.toleranceMinutes !== undefined ? opts.toleranceMinutes : 1;
  const dbInfo = dbService.getDbInfo();

  const decider = DECIDE_MODE === 'off' ? null : (() => {
    const { createEngine } = require('./decision-engine');
    const { AgentClient } = require('./agent-client');
    const { createLocalSource } = require('./local-source');
    const { createAwSource } = require('./aw-source');
    const hasExplicitAw = !!(FLAGS['aw-url'] || process.env.WG_AW_URL);
    return createEngine({
      dbPath: dbInfo.path,
      reminders: [],
      mode: DECIDE_MODE === 'agent' ? 'agent' : 'rule',
      agent: DECIDE_MODE === 'agent' ? new AgentClient({
        baseUrl: AGENT_BASE_URL, model: AGENT_MODEL, apiKey: AGENT_API_KEY, timeoutMs: AGENT_TIMEOUT_MS,
      }) : null,
      aw: createLocalSource({
        getTracker: () => usageTracker,
        getStorage: () => dbService.getUsageStore(),
        fallbackAw: hasExplicitAw ? createAwSource({ baseUrl: AW_URL }) : null,
      }),
      allowWrite: ALLOW_REAL_WRITE,
      toleranceMinutes,
    });
  })();
  let decideInflight = false;

  const rebuild = () => {
    let rows;
    try {
      rows = opts.reminders || dbService.query('SELECT id, time, label, enabled, message, hint, greeting FROM reminders');
    } catch (e) { rows = []; heartbeat('调度取数失败 ' + e.message); }
    if (decider) decider.setReminders(rows);
    if (!sched) sched = new ReminderScheduler(rows, { toleranceMinutes, state: scheduleState });
    else sched.rebuild(rows);
  };
  rebuild();

  heartbeat(`reminder loop start（mode=${HIDDEN_MODE ? 'hidden' : 'gui'}，tick=${TICK_SECONDS}s，`
    + `PID=${process.pid}，popup=${noPopup ? 'OFF(--no-popup)' : 'ON(默认)'}，`
    + `库=${dbInfo.ok ? 'ok' : 'FAIL'}，写开关=${ALLOW_REAL_WRITE ? 'ON' : 'off'}，`
    + `容差=${toleranceMinutes}分，状态=外部持有）`);

  const onTick = (nowOverride, decidedRes, skipHousekeeping) => {
    tickNo += 1;
    const out = { tickNo, fired: false, noPopup, popupShown: false };
    try {
      if (!skipHousekeeping && tickNo % 15 === 1) {
        rebuild();
        heartbeat(`tick #${tickNo} 重建调度器（第 ${scheduleState.rebuildCount} 次，`
          + `已去重 ${scheduleState.fired.size} 条 —— 状态由外部持有，不清空）`);
      }
      const now = nowOverride || new Date();
      let res = decidedRes || null;
      if (!res && decider) {
        if (decideInflight) {
          heartbeat('tick #' + tickNo + ' 上一跳决策未回，跳过本跳');
          return out;
        }
        decideInflight = true;
        decider.tick(now).then((r) => {
          decideInflight = false;
          out.decideSource = r.source;
          if (!r.fire) {
            const srcTxt = r.source ? ' 源=' + r.source : '';
            const msTxt = Number.isFinite(r.elapsedMs) ? ' 用时=' + r.elapsedMs + 'ms' : '';
            heartbeat('tick #' + tickNo + ' decide=skip(' + r.reason + ')' + srcTxt + msTxt
              + (r.error ? ' 错误=' + r.error : ''));
            return;
          }
          onTick(now, r, true);
        }).catch((e) => {
          decideInflight = false;
          heartbeat('tick #' + tickNo + ' 决策异常：' + e.message + ' → 本跳不弹');
        });
        return out;
      }
      if (!res) res = sched.shouldFire(now);
      if (!res.fire) {
        heartbeat(`tick #${tickNo} fire=none ${ALLOW_REAL_WRITE ? '' : '[只读模式]'}`);
        return out;
      }
      out.fired = true;
      out.reason = res.reason;
      out.timeKey = res.timeKey;
      const texts0 = resolvePopupText(null, res.timeKey, res.reminder, now);
      const texts = res.message ? { ...texts0, message: res.message } : texts0;

      const q = quiet.normalize(quietState, now);
      quietState = q;
      out.quiet = q.active;
      if (q.active) {
        heartbeat(`tick #${tickNo} fire=${res.reason}(${res.timeKey}) **已静音，未弹窗**`
          + `（静音到 ${quiet.untilLabel(q) || '-'}，剩 ${Math.round(q.remainingMs / 60000)} 分钟）`);
        return out;
      }

      if (noPopup) {
        heartbeat(`tick #${tickNo} fire=${res.reason}(${res.timeKey}) [--no-popup 只记录，不弹窗]`
          + ` 文案=${JSON.stringify(texts.message).slice(0, 40)}`);
        return out;
      }
      (popupOverride || ensurePopup()).show({
        timeKey: res.timeKey, reminder: res.reminder, texts, reason: res.reason,
      });
      out.popupShown = true;
      heartbeat(`tick #${tickNo} fire=${res.reason}(${res.timeKey}) **弹窗已建**`
        + ` ${ALLOW_REAL_WRITE ? '' : '[只读模式]'} 文案=${JSON.stringify(texts.message).slice(0, 40)}`);
    } catch (e) {
      out.error = e.message;
      heartbeat(`tick #${tickNo} 异常：${e.message}`);
    }
    return out;
  };

  if (opts.manual) {
    return { tick: onTick, scheduler: () => sched, state: scheduleState, tickNo: () => tickNo };
  }

  reminderTimer = setInterval(() => onTick(), TICK_SECONDS * 1000);
  if (reminderTimer && typeof reminderTimer.unref === 'function') reminderTimer.unref();
  return { tick: onTick, scheduler: () => sched, state: scheduleState, tickNo: () => tickNo };
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      heartbeat('[single-instance] 收到重复启动请求 → 唤醒并聚焦当前窗口');
    } catch { /* 忽略 */ }
  }
});

app.whenReady().then(async () => {
  if (invalidFlags || singleLockRejected) return;
  try {
    powerMonitor.on('resume', () => {
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:day-check'); } catch { /* 忽略 */ }
    });
    powerMonitor.on('suspend', () => {
      try { if (usageTracker) usageTracker.flush(); } catch { /* 忽略 */ }
    });
  } catch { /* 忽略 */ }

  try { registerAppUserModelId((m) => heartbeat(m)); } catch { /* 忽略 */ }

  const fullScreenCtl = createFullScreenController({
    getWindow: () => mainWindow,
    getDisplayOf: () => {
      try {
        return (mainWindow && screen.getDisplayMatching(mainWindow.getBounds())) || screen.getPrimaryDisplay();
      } catch { return null; }
    },
    log: (m) => { try { heartbeat(m); } catch { /* 尚未就绪 */ } },
  });
  fullScreen = fullScreenCtl;
  fullScreenCtl.register(ipcMain);

  lifecycle.clearLeftoverMarkerOnGuiStart();

  await freshStorageIfRequested();
  const dbInfo = dbService.openDatabase();
  BOOT.readyMs = Date.now() - BOOT.processStart;

  il.setLockSuffix(LOCK_SUFFIX);
  if (LOCK_SUFFIX) heartbeat(`[lock] 使用测试命名空间后缀 "${LOCK_SUFFIX}"`);

  if (FLAGS.quiet) {
    const kind = String(FLAGS.quiet);
    quietState = kind === 'none'
      ? quiet.normalize(null, new Date())
      : quiet.normalize(quiet.preset(kind, new Date()), new Date());
    heartbeat(`[自检] 预置免打扰：--quiet=${kind} → ${quietState.active ? '已静音到 ' + quiet.untilLabel(quietState) : '未静音'}`);
  }

  if (FLAGS['probe-gui-fail']) {
    const reason = String(FLAGS['probe-gui-fail']);
    lifecycle.setProbeGuiFn(() => ({ ok: false, gui: null, reason: `[自检注入] ${reason}` }));
    heartbeat(`[自检] 已注入"GUI 探测总是失败"：${reason}（用于验证失败路径仍然值守）`);
  }

  if (HIDDEN_MODE) {
    heartbeat(`hidden start（tick=${TICK_SECONDS}s，PID=${process.pid}，无窗常驻，`
      + `库=${dbInfo.ok ? 'ok' : 'FAIL'}，写开关=${ALLOW_REAL_WRITE ? 'ON' : 'off'}）`);
    const acquired = await lifecycle.probeAndAcquireForHidden();
    if (!acquired) return;
    startFocusService('hidden');
    startReminderLoop();
    lifecycle.watchExitSignal();
    lifecycle.armExitAfter(EXIT_AFTER_SEC);
    return;
  }

  const tookOver = await lifecycle.takeoverFromHidden();
  const gotLock = await lifecycle.acquireOwnLock('gui');
  if (!gotLock) {
    heartbeat('[lock] GUI 没拿到锁 → 本实例不跑调度（窗口仍可打开，只读展示）');
  } else {
    startFocusService('gui');
  }

  let bootDrill = null;
  if (FLAGS.drill) {
    const parts = String(FLAGS.drill).split(',').map((s) => s.trim()).filter(Boolean);
    bootDrill = {
      month: parts[0] && /^\d{4}-\d{2}$/.test(parts[0]) ? parts[0] : null,
      day: parts[1] && /^\d{4}-\d{2}-\d{2}$/.test(parts[1]) ? parts[1] : null,
    };
  }

  createWindow();
  heartbeat(`gui start（popup=${NO_POPUP ? 'OFF(--no-popup)' : 'ON(默认)'}，`
    + `库=${dbInfo.ok ? 'ok' : 'FAIL'}，写开关=${ALLOW_REAL_WRITE ? 'ON' : 'off'}，`
    + `接管=${tookOver ? 'yes' : 'no'}，持锁=${gotLock ? 'yes' : 'no'}）`);

  lifecycle.armExitAfter(EXIT_AFTER_SEC);

  const bootSelect = FLAGS['boot-select-task'] ? String(FLAGS['boot-select-task']) : null;
  if (bootSelect) {
    const injectSel = () => {
      try {
        mainWindow.webContents.executeJavaScript(`window.api && window.api.taskSelect(${JSON.stringify(bootSelect)})`);
      } catch { /* 忽略 */ }
    };
    mainWindow.webContents.once('dom-ready', injectSel);
    mainWindow.webContents.once('did-finish-load', injectSel);
    setTimeout(injectSel, 400);
  }

  if (bootDrill) {
    const inject = () => {
      try {
        mainWindow.webContents.executeJavaScript(`window.__BOOT_DRILL = ${JSON.stringify(bootDrill)}; true`);
      } catch { /* 忽略 */ }
    };
    mainWindow.webContents.once('dom-ready', inject);
    mainWindow.webContents.once('did-finish-load', inject);
    setTimeout(inject, 300);
  }

  if (FLAGS['popup-selftest']) {
    await sleep(600);
    selfTest.runPopupSelfTest({
      outPath: path.resolve(String(FLAGS['popup-selftest'])),
      startReminderLoop,
      noPopup: NO_POPUP,
    });
    lifecycle.markQuitting();
    app.quit();
    return;
  }

  if (FLAGS['popup-render-test']) {
    await sleep(900);
    await selfTest.runPopupRenderTest({
      outPath: path.resolve(String(FLAGS['popup-render-test'])),
      flags: FLAGS,
      realPopupDeps,
      heartbeat,
    });
    lifecycle.markQuitting();
    app.quit();
    return;
  }

  if (gotLock) startReminderLoop();
  else heartbeat('gui 未持锁 → 不启动调度循环');

  if (AUTO_EXIT_MS > 0) {
    heartbeat(`auto-exit-ms ${AUTO_EXIT_MS}ms → 到点优雅退出（自检用，不杀进程）`);
    setTimeout(() => { lifecycle.markQuitting(); app.quit(); }, AUTO_EXIT_MS);
  }

  if (FLAGS['tray-quit-selftest']) {
    setTimeout(() => {
      heartbeat('[tray-quit-selftest] 模拟点击托盘「退出小督」');
      quitFromTray();
    }, 2500);
  }

  if (FLAGS['respawn-selftest']) {
    heartbeat('[respawn-selftest] 走一遍 ⑥：退出时会释放锁并重拉隐藏实例');
    setTimeout(() => { lifecycle.markQuitting(); app.quit(); }, 2500);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (HIDDEN_MODE) { heartbeat('window-all-closed → 已忽略（常驻模式不退出）'); return; }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  lifecycle.handleBeforeQuit({
    onStopLoop: () => {
      if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; heartbeat('退出：调度已停'); }
    },
    onStopFocus: stopFocusService,
    onCloseDbs: () => dbService.closeDatabases(),
  });
});

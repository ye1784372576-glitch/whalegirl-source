'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),
  getTheme: () => ipcRenderer.invoke('win:theme-get'),
  setTheme: (theme) => ipcRenderer.invoke('win:theme-set', theme),
  onThemeChanged: (cb) => {
    const h = (_e, payload) => { try { cb(payload); } catch { /* 忽略 */ } };
    ipcRenderer.on('win:theme-changed', h);
    return () => ipcRenderer.removeListener('win:theme-changed', h);
  },
  // 全屏：toggle 进入/退出，exit 只退出，state 给自检对拍"窗口矩形 == 屏幕矩形"
  toggleFullScreen: () => ipcRenderer.invoke('win:fullscreen-toggle'),
  exitFullScreen: () => ipcRenderer.invoke('win:fullscreen-exit'),
  enterFullScreenNoBounds: () => ipcRenderer.invoke('win:fullscreen-enter-nobounds'),
  fullScreenState: () => ipcRenderer.invoke('win:fullscreen-state'),
  // 自检用：直接摆窗口矩形（多尺寸 / "退出还原"对拍时方便）
  setBounds: (x, y, w, h) => ipcRenderer.invoke('win:set-bounds', x, y, w, h),
  /** 主进程**主动推**全屏状态（渲染层同步存一份，探针才能同步读到 —— Promise 无法被克隆） */
  onFullScreenChanged: (cb) => {
    const h = (_e, payload) => { try { cb(payload); } catch { /* 忽略 */ } };
    ipcRenderer.on('win:fullscreen-changed', h);
    return () => ipcRenderer.removeListener('win:fullscreen-changed', h);
  },
  getReminders: () => ipcRenderer.invoke('reminders:list'),
  getStats: (period) => ipcRenderer.invoke('stats:overview', period),
  // 统计页下钻：scope = { month?:'YYYY-MM', day?:'YYYY-MM-DD' }
  getStatsDrill: (period, scope) => ipcRenderer.invoke('stats:drill', period, scope || {}),
  getPomodoro: () => ipcRenderer.invoke('pomodoro:state'),
  // 番茄钟任务：列表 / 新建 / 选中（选中项持久化进 timer_runtime.state_json）
  taskList: () => ipcRenderer.invoke('task:list'),
  taskCreate: (title, opts) => ipcRenderer.invoke('task:create', title, opts || {}),
  taskSelect: (taskId) => ipcRenderer.invoke('task:select', taskId),

  // ---- 待办清单（第 5 页）----
  // list 返回 {ok, todos, tags, counts, writable, today}
  todoList: () => ipcRenderer.invoke('todo:list'),
  todoCreate: (input) => ipcRenderer.invoke('todo:create', input || {}),
  todoUpdate: (id, patch) => ipcRenderer.invoke('todo:update', id, patch || {}),
  todoDone: (id, done) => ipcRenderer.invoke('todo:done', id, done === true),
  todoRemove: (id) => ipcRenderer.invoke('todo:remove', id),
  todoClearDone: () => ipcRenderer.invoke('todo:clear-done'),
  /** 待办 → 直接开一轮专注（打通番茄钟）；minutes 可选 */
  todoFocus: (id, minutes) => ipcRenderer.invoke('todo:focus', id, minutes),
  /** 自检用：读托盘菜单的标签列表 */
  trayMenuLabels: () => ipcRenderer.invoke('tray:menu-labels'),
  minimize: () => ipcRenderer.invoke('win:minimize'),
  close: () => ipcRenderer.invoke('win:close'),
  // 弹窗按钮 → main 侧走 popup-core 的 confirmOpen / later
  popupAction: (action) => ipcRenderer.send('popup:action', action),
  // main 侧推来的卡片状态（按钮态 / 倒计时文案）—— 弹窗页用它刷新显示
  onPopupState: (cb) => {
    const h = (_e, state) => { try { cb(state); } catch { /* 忽略 */ } };
    ipcRenderer.on('popup:state', h);
    return () => ipcRenderer.removeListener('popup:state', h);
  },

  // ---- ① 一键生成今日汇报（kind='report' 填好数据 / 'template' 空白模板）----
  getDailyReport: (kind) => ipcRenderer.invoke('report:daily', kind),
  // ---- ② 打卡 ----
  recordCheckin: () => ipcRenderer.invoke('checkin:record'),
  getCheckinSummary: () => ipcRenderer.invoke('checkin:summary'),
  onCheckinChanged: (cb) => {
    const h = (_e, sum) => { try { cb(sum); } catch { /* 忽略 */ } };
    ipcRenderer.on('checkin:changed', h);
    return () => ipcRenderer.removeListener('checkin:changed', h);
  },
  // ---- ④ 免打扰（状态由渲染层持有，推送主进程）----
  setQuiet: (state) => ipcRenderer.send('quiet:set', state),
  // ---- 写剪贴板：渲染层是 file:// 不是安全上下文，navigator.clipboard 可能不存在，
  //      统一走主进程（那里有真的 electron clipboard）----
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // ---- ⑤ 专注计时（真·主进程计时 + 托盘；状态权威在主进程）----
  getTimer: () => ipcRenderer.invoke('timer:status'),
  startTimer: (opts) => ipcRenderer.invoke('timer:start', opts || {}),
  pauseTimer: () => ipcRenderer.invoke('timer:pause'),
  resumeTimer: () => ipcRenderer.invoke('timer:resume'),
  stopTimer: () => ipcRenderer.invoke('timer:stop'),
  skipBreak: () => ipcRenderer.invoke('timer:skip-break'),
  getRecentFocus: (limit) => ipcRenderer.invoke('stats:recent', limit),
  onTimerChanged: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 忽略 */ } };
    ipcRenderer.on('timer:changed', h);
    return () => ipcRenderer.removeListener('timer:changed', h);
  },
  onTimerDone: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 忽略 */ } };
    ipcRenderer.on('timer:done', h);
    return () => ipcRenderer.removeListener('timer:done', h);
  },
  onDayCheck: (cb) => {
    const h = () => { try { cb(); } catch { /* 忽略 */ } };
    ipcRenderer.on('app:day-check', h);
    return () => ipcRenderer.removeListener('app:day-check', h);
  },

  // ---- ⑥ 屏幕用机统计（集成 MyTimeManager）----
  usageOverview: (date) => ipcRenderer.invoke('usage:overview', date),
  usageHistory: (opts) => ipcRenderer.invoke('usage:history', opts || {}),
  usageTrackerStatus: () => ipcRenderer.invoke('usage:tracker-status'),
  usageTrackerToggle: () => ipcRenderer.invoke('usage:tracker-toggle'),
  usageSetIdleThreshold: (sec) => ipcRenderer.invoke('usage:set-idle-threshold', sec),
  usageDetectSources: () => ipcRenderer.invoke('usage:detect-sources'),
  usageImport: (opts) => ipcRenderer.invoke('usage:import', opts || {}),
  usagePickDbFile: () => ipcRenderer.invoke('usage:pick-db-file'),
  usageClear: () => ipcRenderer.invoke('usage:clear'),
  onUsageUpdated: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 忽略 */ } };
    ipcRenderer.on('usage:updated', h);
    return () => ipcRenderer.removeListener('usage:updated', h);
  },
  onUsageState: (cb) => {
    const h = (_e, p) => { try { cb(p); } catch { /* 忽略 */ } };
    ipcRenderer.on('usage:state', h);
    return () => ipcRenderer.removeListener('usage:state', h);
  },
});

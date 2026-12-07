'use strict';

const stats = require('./stats');
const { buildDailyReport } = require('./daily-report');
const awImporter = require('./aw-importer');

const NO_OWNER = { ok: false, code: 'no_owner', status: 'idle', message: '计时器由另一个小督实例持有。' };

function registerIpcHandlers({
  ipcMain,
  dbService,
  getMainWindow,
  getFocusService,
  getUsageTracker,
  getUsageSessionStartMs,
  getPopup,
  getQuietState,
  setQuietState,
  quietFromRaw,
  quietUntilLabel,
  allowRealWrite,
  bootMetrics,
  heartbeat,
  getTheme,
  setTheme,
}) {
  ipcMain.handle('app:info', () => {
    const dbInfo = dbService.getDbInfo();
    const focusService = getFocusService();
    return {
      dbPath: dbInfo.path,
      dbSource: dbInfo.source,
      dbPinnedByEnv: dbInfo.pinnedByEnv,
      dbOk: dbInfo.ok,
      dbError: dbInfo.error,
      readOnlyVerified: dbInfo.readOnlyVerified,
      readOnlyProbeMessage: dbInfo.readOnlyProbeMessage,
      candidateCount: dbInfo.candidates.length,
      candidatesBySource: (() => {
        const g = {};
        for (const c of dbInfo.candidates) {
          if (!g[c.source]) g[c.source] = [];
          if (g[c.source].length < 4) g[c.source].push(c.path);
        }
        return g;
      })(),
      versions: {
        electron: process.versions.electron,
        node: process.versions.node,
        chrome: process.versions.chrome,
      },
      allowRealWrite,
      theme: getTheme ? getTheme() : 'dark',
      timerOwner: !!focusService,
      trayReady: !!(focusService && focusService.tray),
      boot: {
        processStartEpoch: bootMetrics.processStart,
        locateMs: bootMetrics.locateMs,
        openMs: bootMetrics.openMs,
        totalDbMs: bootMetrics.totalDbMs,
        readyMs: bootMetrics.readyMs,
      },
    };
  });

  ipcMain.handle('reminders:list', () => {
    const rows = dbService.loadReminders();
    return { rows, next: dbService.nextReminder(rows) };
  });

  ipcMain.handle('stats:overview', (_e, period) => dbService.buildStats(period || 'all'));
  ipcMain.handle('stats:drill', (_e, period, scope) => {
    const sc = scope || {};
    return dbService.buildStatsDrill(period, { scopeMonth: sc.month || null, scopeDay: sc.day || null });
  });

  ipcMain.handle('report:daily', (_e, kind) => {
    const t0 = Date.now();
    try {
      const sessions = dbService.loadFocusSessions();
      if (kind === 'template') {
        const { defaultClipboardTemplate } = require('./popup-core');
        const now = new Date();
        const p = (n) => String(n).padStart(2, '0');
        const timeKey = `${p(now.getHours())}:${p(now.getMinutes())}`;
        return { ok: true, mode: 'template', text: defaultClipboardTemplate(null, timeKey), summary: null, ms: Date.now() - t0 };
      }
      const r = buildDailyReport(sessions);
      return { ok: true, ...r, ms: Date.now() - t0 };
    } catch (e) {
      heartbeat(`生成今日汇报失败：${e.message}`);
      return { ok: false, error: e.message, ms: Date.now() - t0 };
    }
  });

  ipcMain.handle('checkin:record', () => {
    try {
      const checkinStore = dbService.getCheckinStore();
      const r = checkinStore ? checkinStore.record() : { ok: false, reason: 'no-store' };
      heartbeat(`打卡：${r.ok ? '已记录 ' + r.id : '未记录（' + r.reason + '）'}`);
      const summary = checkinStore ? checkinStore.summary() : null;
      return { ...r, summary };
    } catch (e) {
      heartbeat(`打卡失败：${e.message}`);
      return { ok: false, reason: 'error', error: e.message };
    }
  });

  ipcMain.handle('checkin:summary', () => {
    try {
      const checkinStore = dbService.getCheckinStore();
      return checkinStore ? checkinStore.summary() : null;
    } catch (e) {
      heartbeat(`读打卡汇总失败：${e.message}`);
      return null;
    }
  });

  ipcMain.handle('clipboard:write', (_e, text) => {
    try {
      require('electron').clipboard.writeText(String(text == null ? '' : text));
      return { ok: true, length: String(text == null ? '' : text).length };
    } catch (e) {
      heartbeat(`写剪贴板失败：${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.on('quiet:set', (_e, state) => {
    const before = getQuietState();
    const next = quietFromRaw(state);
    setQuietState(next);
    heartbeat(`免打扰：${next.active
      ? `已静音，到 ${quietUntilLabel(next) || '-'} 恢复（之前：${before.active ? '已静音' : '未静音'}）`
      : '已取消静音（恢复弹窗）'}`);
  });

  ipcMain.handle('pomodoro:state', () => dbService.loadPomodoroState());

  ipcMain.handle('timer:status', () => {
    const focusService = getFocusService();
    return focusService ? focusService.timer.status() : NO_OWNER;
  });
  ipcMain.handle('timer:start', (_e, opts) => {
    const focusService = getFocusService();
    if (!focusService) return NO_OWNER;
    const r = focusService.timer.start(opts || {});
    heartbeat(`[timer] 开始（${r.ok ? `${r.status.phase} ${Math.round(r.status.durationMs / 60000)} 分钟` : r.code}）`);
    return r;
  });
  ipcMain.handle('timer:pause', () => {
    const focusService = getFocusService();
    return focusService ? focusService.timer.pause() : NO_OWNER;
  });
  ipcMain.handle('timer:resume', () => {
    const focusService = getFocusService();
    return focusService ? focusService.timer.resume() : NO_OWNER;
  });
  ipcMain.handle('timer:stop', () => {
    const focusService = getFocusService();
    if (!focusService) return NO_OWNER;
    const r = focusService.timer.stop();
    dbService.invalidateStatsCache();
    heartbeat(`[timer] 结束本轮（${r.recorded ? '已记 abandoned' : '未落库'}）`);
    return r;
  });
  ipcMain.handle('timer:skip-break', () => {
    const focusService = getFocusService();
    if (!focusService) return NO_OWNER;
    const r = focusService.timer.skipToFocus();
    if (r.ok) heartbeat('[timer] 跳过休息 → 回到专注待开始');
    return r;
  });

  ipcMain.handle('stats:recent', (_e, limit) => {
    const n = Math.min(20, Math.max(1, Math.round(Number(limit) || 6)));
    try {
      const rows = dbService.query(
        `SELECT s.started_at, s.ended_at, s.actual_duration_ms, s.duration_ms,
                COALESCE(t.title, '未绑定任务') AS task_title
           FROM timer_sessions s LEFT JOIN tasks t ON t.id = s.task_id
          WHERE s.phase = 'focus' AND s.completed = 1
          ORDER BY s.started_at DESC LIMIT ?`, [n]
      );
      return {
        ok: true,
        rows: rows.map((r) => ({
          startedAt: r.started_at,
          endedAt: r.ended_at,
          taskTitle: r.task_title,
          minutes: stats.minutesOf(r),
        })),
      };
    } catch (e) {
      return { ok: false, rows: [], error: e.message };
    }
  });

  ipcMain.handle('task:list', () => {
    const taskStore = dbService.getTaskStore();
    if (!taskStore) return { ok: false, code: 'no_store', message: '任务存储未初始化。', tasks: [] };
    try {
      const tasks = taskStore.all();
      const sel = taskStore.selectedTask();
      return {
        ok: true, tasks,
        selectedTaskId: sel && sel.task ? sel.task.id : (sel && sel.raw ? sel.raw : null),
        selectedMissing: !!(sel && sel.missing),
        writable: !taskStore.readonly,
      };
    } catch (e) {
      return { ok: false, code: 'db', message: e.message, tasks: [] };
    }
  });

  ipcMain.handle('task:create', (_e, title, opts) => {
    const taskStore = dbService.getTaskStore();
    if (!taskStore) return { ok: false, code: 'no_store', message: '任务存储未初始化。' };
    try {
      const r = taskStore.create(title, { confirmDuplicate: !!(opts && opts.confirmDuplicate) });
      if (r.ok) {
        dbService.invalidateStatsCache();
        heartbeat(`[task] 界面新建任务成功：${r.title}（${r.id}，sort=${r.sortOrder}）`);
      } else {
        heartbeat(`[task] 界面新建任务被拒：code=${r.code} title=${JSON.stringify(String(title))}`);
      }
      return r;
    } catch (e) {
      const m = String(e && e.message || e);
      heartbeat(`[task] 新建任务异常：${m}`);
      return { ok: false, code: 'exception', message: m };
    }
  });

  ipcMain.handle('task:select', (_e, taskId) => {
    const taskStore = dbService.getTaskStore();
    if (!taskStore) return { ok: false, code: 'no_store', message: '任务存储未初始化。' };
    try {
      const r = taskStore.select(taskId);
      heartbeat(`[task] ${r.ok ? '选中' : '选中失败'}：${r.ok ? (r.taskId || '(清空)') : r.code}`
        + (r.ok ? '' : ` ${r.message}`));
      return r;
    } catch (e) {
      return { ok: false, code: 'exception', message: String(e && e.message || e) };
    }
  });

  ipcMain.handle('todo:list', () => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) {
      return { ok: false, code: 'no_store', message: '待办存储未初始化。', todos: [], tags: [], counts: null };
    }
    try {
      return {
        ok: true,
        todos: todoStore.all(),
        tags: todoStore.tags(),
        counts: todoStore.count(),
        quadrant: todoStore.quadrantCount(),
        writable: !todoStore.readonly,
        today: dbService.todayLocalTodo(),
      };
    } catch (e) {
      return { ok: false, code: 'db', message: e.message, todos: [], tags: [], counts: null };
    }
  });

  ipcMain.handle('todo:create', (_e, input) => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    try {
      const r = todoStore.create(input || {});
      if (r.ok) heartbeat(`[todo] 界面新建成功：「${r.todo.title}」（${r.todo.id}）`);
      else heartbeat(`[todo] 界面新建被拒：code=${r.code} title=${JSON.stringify(String((input || {}).title))}`);
      return r;
    } catch (e) {
      return { ok: false, code: 'exception', message: String(e && e.message || e) };
    }
  });

  ipcMain.handle('todo:update', (_e, id, patch) => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    try { return todoStore.update(id, patch || {}); }
    catch (e) { return { ok: false, code: 'exception', message: String(e && e.message || e) }; }
  });

  ipcMain.handle('todo:done', (_e, id, done) => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    try {
      const r = todoStore.setDone(id, done === true);
      if (r.ok) heartbeat(`[todo] 界面${done ? '勾选完成' : '取消完成'}：${id}`);
      return r;
    } catch (e) {
      return { ok: false, code: 'exception', message: String(e && e.message || e) };
    }
  });

  ipcMain.handle('todo:remove', (_e, id) => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    try { return todoStore.remove(id); }
    catch (e) { return { ok: false, code: 'exception', message: String(e && e.message || e) }; }
  });

  ipcMain.handle('todo:clear-done', () => {
    const todoStore = dbService.getTodoStore();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    try { return todoStore.clearDone(); }
    catch (e) { return { ok: false, code: 'exception', message: String(e && e.message || e) }; }
  });

  ipcMain.handle('todo:focus', (_e, id, minutes) => {
    const todoStore = dbService.getTodoStore();
    const taskStore = dbService.getTaskStore();
    const focusService = getFocusService();
    if (!todoStore) return { ok: false, code: 'no_store', message: '待办存储未初始化。' };
    if (!focusService) return NO_OWNER;
    try {
      const todo = todoStore.get(id);
      if (!todo) return { ok: false, code: 'not_found', message: `待办不存在：${id}` };
      if (todo.done_at) return { ok: false, code: 'done', message: '这条已经完成了，先取消勾选再开始专注。' };

      const st = focusService.timer.status();
      if (st && st.status === 'running') {
        return { ok: false, code: 'running', message: '已经在计时了，先结束或暂停当前这轮。', status: st };
      }
      if (st && st.status === 'paused') {
        return {
          ok: false, code: 'paused',
          message: '当前这轮是暂停状态。先点「继续」把它跑完或「结束本轮」，再换待办开始。',
          status: st,
        };
      }

      const t = dbService.ensureTaskForTodo(todo);
      if (!t.ok) return t;

      if (todo.task_id !== t.taskId) {
        const b = todoStore.bindTask(id, t.taskId);
        if (!b.ok) heartbeat(`[todo] 回写 task_id 失败（不影响计时）：${b.message}`);
      }
      const sel = taskStore ? taskStore.select(t.taskId) : { ok: false };
      if (!sel.ok) heartbeat(`[todo] 选中任务失败（计时仍按显式 taskId 走）：${sel.message || ''}`);

      const r = focusService.timer.start({ taskId: t.taskId, ...(minutes ? { minutes: Number(minutes) } : {}) });
      heartbeat(`[todo] 待办「${todo.title}」→ 专注任务 ${t.taskId}`
        + `（${t.created ? '新建' : t.reused === 'bound' ? '沿用已绑定' : '复用同名'}），计时 ${r.ok ? '已开始' : r.code}`);
      if (!r.ok) return r;
      return { ok: true, taskId: t.taskId, created: t.created, reused: t.reused, status: r.status, todoTitle: todo.title };
    } catch (e) {
      return { ok: false, code: 'exception', message: String(e && e.message || e) };
    }
  });

  ipcMain.handle('tray:menu-labels', () => {
    try {
      const focusService = getFocusService();
      if (!focusService || !focusService.tray) return { ok: false, labels: [] };
      return { ok: true, labels: focusService.tray.menuLabels() };
    } catch (e) { return { ok: false, labels: [], error: e.message }; }
  });

  ipcMain.handle('win:theme-get', () => ({
    ok: true,
    theme: getTheme ? getTheme() : 'dark',
    writable: !!dbService.getRwDb(),
  }));

  ipcMain.handle('win:theme-set', async (_e, nextTheme) => {
    if (!setTheme) return { ok: false, code: 'unsupported', theme: getTheme ? getTheme() : 'dark' };
    try {
      return await setTheme(nextTheme);
    } catch (e) {
      return { ok: false, code: 'exception', message: String((e && e.message) || e), theme: getTheme ? getTheme() : 'dark' };
    }
  });

  // ---- 用机统计 & 历史导入 ----
  const fallbackTrackerStatus = () => {
    const usageStore = dbService.getUsageStore();
    const settings = dbService.loadSettings() || {};
    const idleThresholdSec = Number(settings.usage_idle_threshold_sec) || 300;
    return {
      running: false,
      paused: false,
      tracking: false,
      isIdle: false,
      idleSec: 0,
      idleThresholdSec,
      currentApp: null,
      currentCategory: null,
      currentWebsite: null,
      pendingSec: 0,
      writable: !!(usageStore && !usageStore.readonly),
    };
  };

  ipcMain.handle('usage:overview', (_e, date) => {
    const usageStore = dbService.getUsageStore();
    if (!usageStore) return { ok: false, code: 'no_store', message: '用机存储未初始化。' };
    try {
      const tracker = getUsageTracker ? getUsageTracker() : null;
      if (tracker) tracker.flush();
      const overview = usageStore.getOverview({ date: date || undefined });
      return {
        ok: true,
        ...overview,
        tracker: tracker ? tracker.status() : fallbackTrackerStatus(),
      };
    } catch (e) {
      return { ok: false, code: 'db', message: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('usage:history', (_e, opts) => {
    const usageStore = dbService.getUsageStore();
    if (!usageStore) return { ok: false, code: 'no_store', message: '用机存储未初始化。' };
    try {
      const tracker = getUsageTracker ? getUsageTracker() : null;
      if (tracker) tracker.flush();
      return { ok: true, ...usageStore.getHistory(opts || {}) };
    } catch (e) {
      return { ok: false, code: 'db', message: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('usage:tracker-status', () => {
    const tracker = getUsageTracker ? getUsageTracker() : null;
    return { ok: true, status: tracker ? tracker.status() : fallbackTrackerStatus() };
  });

  ipcMain.handle('usage:tracker-toggle', () => {
    const tracker = getUsageTracker ? getUsageTracker() : null;
    const usageStore = dbService.getUsageStore();
    if (!tracker) {
      return {
        ok: false,
        code: (usageStore && usageStore.readonly) ? 'readonly' : 'no_tracker',
        message: (usageStore && usageStore.readonly)
          ? '真库只读模式，无法开启实时写入采集。'
          : '用机采集器由另一个小督实例持有或未启动。',
      };
    }
    const status = tracker.togglePause();
    heartbeat(`[usage] 界面切换采集状态：${status.paused ? '已暂停' : '已恢复'}`);
    return { ok: true, status };
  });

  ipcMain.handle('usage:set-idle-threshold', (_e, sec) => {
    const tracker = getUsageTracker ? getUsageTracker() : null;
    const n = Math.max(30, Math.min(7200, Math.round(Number(sec) || 300)));
    const saved = dbService.setSetting('usage_idle_threshold_sec', String(n));
    const applied = tracker ? tracker.setIdleThreshold(n) : n;
    heartbeat(`[usage] 空闲停表阈值设为 ${applied}s（落库=${saved.ok ? 'sqlite' : saved.code}）`);
    return { ok: true, idleThresholdSec: applied, persisted: !!saved.ok, message: saved.message || null };
  });

  ipcMain.handle('usage:detect-sources', () => {
    try {
      return { ok: true, sources: awImporter.detectSources() };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e), sources: {} };
    }
  });

  ipcMain.handle('usage:import', (_e, opts) => {
    const usageStore = dbService.getUsageStore();
    if (!usageStore) return { ok: false, code: 'no_store', message: '用机存储未初始化。' };
    try {
      const tracker = getUsageTracker ? getUsageTracker() : null;
      if (tracker) tracker.flush();
      const res = awImporter.importHistory(usageStore, {
        ...(opts || {}),
        liveSessionStartMs: getUsageSessionStartMs ? getUsageSessionStartMs() : null,
      });
      if (res.ok) heartbeat(`[usage] 导入历史（${(opts && opts.source) || 'aw'}）：${res.message}`);
      else heartbeat(`[usage] 导入失败：${res.message}`);
      return res;
    } catch (e) {
      const msg = String((e && e.message) || e);
      heartbeat(`[usage] 导入异常：${msg}`);
      return { ok: false, code: 'exception', message: msg };
    }
  });

  ipcMain.handle('usage:pick-db-file', async () => {
    try {
      const { dialog } = require('electron');
      const win = getMainWindow ? getMainWindow() : null;
      const r = await dialog.showOpenDialog(win || undefined, {
        title: '选择 ActivityWatch 或 MyTimeManager 数据库文件',
        properties: ['openFile'],
        filters: [
          { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: true, canceled: true, path: null };
      return { ok: true, canceled: false, path: r.filePaths[0] };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('usage:clear', () => {
    const usageStore = dbService.getUsageStore();
    if (!usageStore) return { ok: false, code: 'no_store', message: '用机存储未初始化。' };
    const r = usageStore.clearAll();
    if (r.ok) {
      dbService.setSetting('usage_aw_today_done', '');
      heartbeat('[usage] 已清空用机统计记录');
    }
    return r;
  });

  ipcMain.handle('win:minimize', () => {
    const win = getMainWindow();
    if (win) win.minimize();
  });
  ipcMain.handle('win:close', () => {
    const win = getMainWindow();
    if (win) win.close();
  });

  let popupActionHandled = null;
  ipcMain.on('popup:action', (_e, action) => {
    const popup = getPopup();
    if (!popup) return;
    const current = popup.current;
    const already = popupActionHandled && popupActionHandled.popup === current
      && (popupActionHandled.actions || []).includes(action);
    heartbeat(`弹窗按钮：${action}${already ? '（本弹窗此前已处理过该动作）' : ''}`);
    if (already) return;
    if (!popupActionHandled || popupActionHandled.popup !== current) {
      popupActionHandled = { popup: current, actions: [] };
    }
    popupActionHandled.actions.push(action);

    if (action === 'open') {
      try {
        const checkinStore = dbService.getCheckinStore();
        const r = checkinStore ? checkinStore.record() : { ok: false, reason: 'no-store' };
        heartbeat(`弹窗按钮 open → 打卡：${r.ok ? '已记录 ' + r.id : '未记录（' + r.reason + '）'}`);
        if (r.ok || r.reason === 'readonly') {
          try {
            const sum = checkinStore ? checkinStore.summary() : null;
            const win = getMainWindow();
            if (win && !win.isDestroyed()) win.webContents.send('checkin:changed', sum);
          } catch { /* 通知失败不影响弹窗 */ }
        }
      } catch (e) { heartbeat(`打卡异常（不影响弹窗）：${e.message}`); }

      popup.confirmOpen()
        .then((r) => {
          if (r && r.idempotent) heartbeat(`弹窗按钮：open 被忽略（${r.reason}）—— 未重复复制/开网页/重置倒计时`);
        })
        .catch((e) => heartbeat(`弹窗按钮：open 出错 ${e.message}`));
    } else if (action === 'later') {
      const r = popup.later(5);
      if (r && r.idempotent) heartbeat(`弹窗按钮：later 被忽略（${r.reason}）`);
    }
  });
}

module.exports = { registerIpcHandlers, NO_OWNER };

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { findDatabase } = require('./db-locate');
const stats = require('./stats');
const { CheckinStore } = require('./checkin');
const { TaskStore } = require('./task-store');
const { TodoStore, REAL_DB, todayLocal: todoTodayLocal } = require('./todo-store');
const { UsageStore } = require('./usage-store');

function isRealDbPath(p) {
  if (!p) return false;
  try {
    return fs.realpathSync(p).toLowerCase() === fs.realpathSync(REAL_DB).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase() === path.resolve(REAL_DB).toLowerCase();
  }
}

/**
 * 数据库与查询服务：统一管理只读/共享可写连接、各业务 Store 与统计查询缓存。
 * 红线：路径是真库且 allowRealWrite=false 时，绝不建可写连接。
 */
function createDbService({ rootDir, allowRealWrite, heartbeat, bootMetrics }) {
  let db = null;
  let rwDb = null;
  let checkinStore = null;
  let taskStore = null;
  let todoStore = null;
  let usageStore = null;
  let dbInfo = {
    path: null,
    source: null,
    pinnedByEnv: false,
    candidates: [],
    ok: false,
    error: null,
    readOnlyVerified: null,
  };

  let localWriteEpoch = 0;
  let cachedFocus = null; // { dataVer, epoch, rows, completedIds }

  function invalidateStatsCache() {
    localWriteEpoch += 1;
    cachedFocus = null;
  }

  function currentDataVersion() {
    if (!db) return -1;
    try {
      const row = db.prepare('PRAGMA data_version').get();
      return row ? Number(row.data_version) : 0;
    } catch {
      return -1;
    }
  }

  function openDatabase() {
    const t0 = Date.now();
    const found = findDatabase(rootDir);
    bootMetrics.locateMs = Date.now() - t0;
    dbInfo = {
      path: found.path,
      source: found.source,
      pinnedByEnv: found.pinnedByEnv,
      candidates: found.candidates,
      ok: false,
      error: null,
      readOnlyVerified: null,
    };

    if (!found.path) {
      dbInfo.error = found.pinnedByEnv
        ? `显式指定的库路径不是文件：${(found.candidates[0] || {}).path}`
          + '（--db / WHALEGIRL_DB 是权威的，不会回落到其它路径）'
        : `找不到 whalegirl.sqlite（已探过 ${found.candidates.length} 个路径）`;
      bootMetrics.totalDbMs = bootMetrics.locateMs;
      return dbInfo;
    }

    const t1 = Date.now();
    try {
      db = new DatabaseSync(found.path, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }

      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      if (!tables.includes('reminders')) {
        throw new Error(
          `这个文件不是小督的库（缺 reminders 表）。实际解析到的路径：${found.path}；`
          + `库内表：${tables.length ? tables.join(', ') : '(空库，一张表都没有)'}`
        );
      }

      let probeErr = null;
      try {
        db.exec('BEGIN');
        db.exec('CREATE TABLE __readonly_probe__(x)');
        db.exec('ROLLBACK');
      } catch (e) {
        probeErr = e.message;
        try { db.exec('ROLLBACK'); } catch { /* 已经不在事务里 */ }
      }
      dbInfo.readOnlyVerified = probeErr !== null;
      dbInfo.readOnlyProbeMessage = probeErr;
      dbInfo.ok = true;

      // 写闸门：仅当非真库或显式 --allow-real-write 时才建唯一共享可写连接
      const canOpenWritable = !isRealDbPath(found.path) || allowRealWrite === true;
      if (canOpenWritable) {
        try {
          rwDb = new DatabaseSync(found.path, { readOnly: false });
          try { rwDb.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
          try { rwDb.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
        } catch (e) {
          rwDb = null;
          heartbeat(`[db] 共享可写连接打开失败，各 Store 降级为只读：${e.message}`);
        }
      }

      const storeDb = rwDb || db;
      const storeOpts = {
        db: storeDb,
        readonly: !rwDb,
        allowRealWrite,
        onLog: (m) => heartbeat(m),
      };

      try {
        checkinStore = new CheckinStore(found.path, storeOpts);
        dbInfo.checkinReadonly = checkinStore.readonly;
      } catch (e) {
        checkinStore = null;
        dbInfo.checkinError = e.message;
        heartbeat(`打卡存储初始化失败（不影响其它功能）：${e.message}`);
      }

      try {
        taskStore = new TaskStore(found.path, storeOpts);
        dbInfo.taskReadonly = taskStore.readonly;
      } catch (e) {
        taskStore = null;
        dbInfo.taskError = e.message;
        heartbeat(`任务存储初始化失败（不影响其它功能）：${e.message}`);
      }

      try {
        todoStore = new TodoStore(found.path, storeOpts);
        dbInfo.todoReadonly = todoStore.readonly;
        dbInfo.todoTable = todoStore.hasTable();
      } catch (e) {
        todoStore = null;
        dbInfo.todoError = e.message;
        heartbeat(`待办存储初始化失败（不影响其它功能）：${e.message}`);
      }

      try {
        usageStore = new UsageStore(found.path, storeOpts);
        dbInfo.usageReadonly = usageStore.readonly;
        dbInfo.usageTables = usageStore.hasTables();
      } catch (e) {
        usageStore = null;
        dbInfo.usageError = e.message;
        heartbeat(`用机统计存储初始化失败（不影响其它功能）：${e.message}`);
      }
    } catch (e) {
      dbInfo.error = e.message;
      try { db && db.close(); } catch { /* ignore */ }
      try { rwDb && rwDb.close(); } catch { /* ignore */ }
      db = null;
      rwDb = null;
    }
    bootMetrics.openMs = Date.now() - t1;
    bootMetrics.totalDbMs = bootMetrics.locateMs + bootMetrics.openMs;
    return dbInfo;
  }

  function closeDatabases() {
    try { checkinStore && checkinStore.close(); } catch { /* ignore */ }
    try { todoStore && todoStore.close(); } catch { /* ignore */ }
    try { usageStore && usageStore.close(); } catch { /* ignore */ }
    try { rwDb && rwDb.close(); } catch { /* ignore */ }
    try { db && db.close(); } catch { /* ignore */ }
    checkinStore = null;
    taskStore = null;
    todoStore = null;
    usageStore = null;
    rwDb = null;
    db = null;
    cachedFocus = null;
  }

  function todayLocalTodo(now = new Date()) {
    return todoTodayLocal(now);
  }

  function query(sql, params = []) {
    if (!db) return [];
    return db.prepare(sql).all(...params);
  }

  function queryOne(sql, params = []) {
    const rows = query(sql, params);
    return rows.length ? rows[0] : null;
  }

  function getCachedFocusData() {
    const dataVer = currentDataVersion();
    if (
      cachedFocus &&
      dataVer !== -1 &&
      cachedFocus.dataVer === dataVer &&
      cachedFocus.epoch === localWriteEpoch
    ) {
      return cachedFocus;
    }
    let rows = [];
    let completedIds = [];
    try { rows = query(stats.FOCUS_ROWS_SQL); } catch { rows = []; }
    try { completedIds = query('SELECT id FROM tasks WHERE completed_at IS NOT NULL'); } catch { completedIds = []; }
    cachedFocus = { dataVer, epoch: localWriteEpoch, rows, completedIds };
    return cachedFocus;
  }

  function loadFocusSessions() {
    return getCachedFocusData().rows;
  }

  function completedTaskIds() {
    return getCachedFocusData().completedIds;
  }

  function buildStats(period) {
    const d = getCachedFocusData();
    return stats.buildStats(d.rows, period || 'all', d.completedIds);
  }

  function buildStatsDrill(period, scope = {}) {
    return stats.buildDrill(loadFocusSessions(), period || 'all', {
      scopeMonth: scope.scopeMonth || null,
      scopeDay: scope.scopeDay || null,
    });
  }

  function loadReminders() {
    try {
      return query('SELECT * FROM reminders ORDER BY time ASC, sort_order ASC');
    } catch {
      return [];
    }
  }

  function nextReminder(rows) {
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const enabled = rows.filter((r) => r.enabled === 1);
    if (!enabled.length) return null;

    const sorted = enabled
      .map((r) => {
        const [h, m] = String(r.time).split(':').map(Number);
        return { ...r, minutes: h * 60 + m };
      })
      .sort((a, b) => a.minutes - b.minutes);

    const upcoming = sorted.find((r) => r.minutes > nowMin);
    if (upcoming) return { ...upcoming, tomorrow: false, nextFromMinutes: upcoming.minutes };
    return { ...sorted[0], tomorrow: true, nextFromMinutes: null };
  }

  function loadTasks() {
    try {
      return query('SELECT * FROM tasks ORDER BY sort_order ASC, created_at ASC');
    } catch {
      return [];
    }
  }

  function loadSettings() {
    const out = {};
    try {
      for (const r of query('SELECT key, value FROM settings')) out[r.key] = r.value;
    } catch { /* 忽略 */ }
    return out;
  }

  function setSetting(key, value) {
    if (!rwDb || (isRealDbPath(dbInfo.path) && allowRealWrite !== true)) {
      return { ok: false, code: 'readonly', message: '当前是真库只读模式，外观设置仅在本次窗口内有效。' };
    }
    try {
      rwDb.prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) '
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
      ).run(String(key), String(value), new Date().toISOString());
      return { ok: true, key: String(key), value: String(value) };
    } catch (e) {
      return { ok: false, code: 'db', message: e.message };
    }
  }

  function loadTodayFocus() {
    return stats.todayFocus(loadFocusSessions());
  }

  function loadPomodoroState() {
    const settings = loadSettings();
    const sessions = loadFocusSessions();
    const agg = stats.pomodoroBreakdown(sessions);
    const num = (k, d) => {
      const v = Number(settings[k]);
      return Number.isFinite(v) && v > 0 ? v : d;
    };

    const aggRowOf = (name) => agg.byName.get(name) || { pomodoros: 0, minutes: 0, todayPomodoros: 0 };
    const taskGroups = loadTasks().map((t) => ({
      id: t.id,
      title: t.title,
      completed_at: t.completed_at,
      ...aggRowOf(t.title),
    }));
    const unbound = agg.byName.get('未绑定任务') || { pomodoros: 0, minutes: 0 };

    const today = stats.todayFocus(sessions);
    const seenTitle = new Set();
    let todayCompletedTasks = 0;
    for (const t of taskGroups) {
      if (seenTitle.has(t.title)) continue;
      seenTitle.add(t.title);
      if (t.completed_at && stats.localDay(t.completed_at) === today.date) todayCompletedTasks += 1;
    }

    return {
      taskGroups,
      tasks: taskGroups,
      focusMinutes: num('focusMinutes', 25),
      shortBreakMinutes: num('shortBreakMinutes', 5),
      longBreakMinutes: num('longBreakMinutes', 15),
      longBreakEvery: num('longBreakEvery', 4),
      today: { ...today, completedTasks: todayCompletedTasks },
      unbound,
      theme: settings.theme || 'dark',
    };
  }

  function taskTitleById(id) {
    if (!id) return null;
    try { return (queryOne('SELECT title FROM tasks WHERE id = ?', [id]) || {}).title || null; } catch { return null; }
  }

  function ensureTaskForTodo(todo) {
    if (!taskStore) return { ok: false, code: 'no_store', message: '任务存储未初始化。' };
    if (taskStore.readonly) {
      return { ok: false, code: 'readonly', message: '真库只读模式：无法把待办绑到专注任务（需要 --allow-real-write）。' };
    }
    if (todo.task_id) {
      const hit = taskStore.all().find((t) => t.id === todo.task_id);
      if (hit) return { ok: true, taskId: hit.id, created: false, reused: 'bound' };
    }
    const same = taskStore.findByTitle(String(todo.title).trim());
    if (same.length) {
      const pick = same.find((t) => !t.completed_at) || same[0];
      return { ok: true, taskId: pick.id, created: false, reused: 'same-name' };
    }
    const title = [...String(todo.title).trim()].slice(0, 40).join('');
    const afterTrim = taskStore.findByTitle(title);
    if (afterTrim.length) {
      const pick2 = afterTrim.find((t) => !t.completed_at) || afterTrim[0];
      return { ok: true, taskId: pick2.id, created: false, reused: 'trimmed' };
    }
    const r = taskStore.create(title, {});
    if (!r.ok) return { ok: false, code: r.code || 'task_create', message: r.message || '创建专注任务失败。' };
    invalidateStatsCache();
    return { ok: true, taskId: r.id, created: true, reused: null };
  }

  return {
    openDatabase,
    closeDatabases,
    getDb: () => db,
    getRwDb: () => rwDb,
    getDbInfo: () => dbInfo,
    getCheckinStore: () => checkinStore,
    getTaskStore: () => taskStore,
    getTodoStore: () => todoStore,
    getUsageStore: () => usageStore,
    query,
    queryOne,
    invalidateStatsCache,
    loadFocusSessions,
    completedTaskIds,
    buildStats,
    buildStatsDrill,
    loadReminders,
    nextReminder,
    loadTasks,
    loadSettings,
    setSetting,
    loadTodayFocus,
    loadPomodoroState,
    taskTitleById,
    ensureTaskForTodo,
    todayLocalTodo,
  };
}

module.exports = { createDbService };

'use strict';

/* ===========================================================================
   屏幕用机统计数据层（移植自 MyTimeManager DataSQLiteStorage.cs）
   ===========================================================================
   两张独立表（与既有 reminders / tasks / timer_sessions / todos 完全隔离）：
     1. app_usage_logs (app_name, process_name, category, website, duration_seconds, record_date)
        PK (process_name, website, record_date)
     2. app_minute_usage (record_date, minute_of_day, app_name, seconds)
        PK (record_date, minute_of_day, app_name)

   红线一致：
     · 路径是真库且未显式 allowRealWrite 时 readonly=true，绝不建可写表/不做 DDL/不做写。
     · 只读连接遇尚未建表的旧库时安全返回空列表，不抛异常。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const classifier = require('./app-classifier');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

const APP_PALETTE = [
  '#4C9FE0', // azure
  '#58C48C', // mint green
  '#E2B962', // gold
  '#E2765F', // coral red
  '#C57BDB', // purple
  '#4FC3DF', // teal
  '#F09A5B', // orange
  '#7B8EE8', // indigo blue
];

const pad2 = (n) => String(n).padStart(2, '0');

function todayLocal(now = new Date()) {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function addDays(dayStr, delta) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function mondayOf(dayStr) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  dt.setDate(dt.getDate() + offset);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function daysInMonth(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

function isRealDbPath(p) {
  if (!p) return false;
  try {
    return fs.realpathSync(p).toLowerCase() === fs.realpathSync(REAL_DB).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase() === path.resolve(REAL_DB).toLowerCase();
  }
}

function colorForKey(key) {
  if (key === '__rest__') return '#7A8D9E';
  let h = 2166136261;
  const s = String(key || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return APP_PALETTE[(h >>> 0) % APP_PALETTE.length];
}

class UsageStore {
  constructor(dbPath, opts = {}) {
    this.dbPath = dbPath;
    const isReal = isRealDbPath(dbPath);
    const allow = opts.allowRealWrite === true;
    this.readonly = isReal ? !allow : !!opts.readonly;
    this.onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      this.db = new DatabaseSync(dbPath, { readOnly: this.readonly });
      this.ownsDb = true;
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* ignore */ }
    }

    if (!this.readonly) {
      this.ensureSchema();
    }
  }

  getSetting(key) {
    if (!this.db) return null;
    try {
      const hasSettings = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
      if (hasSettings) {
        const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key));
        if (row) return row.value;
      }
      const hasMeta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_usage_meta'").get();
      if (hasMeta) {
        const row = this.db.prepare('SELECT value FROM app_usage_meta WHERE key = ?').get(String(key));
        if (row) return row.value;
      }
    } catch { /* ignore */ }
    return null;
  }

  setSetting(key, value) {
    const g = this._guardWritable();
    if (g) return g;
    try {
      const hasSettings = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
      const now = new Date().toISOString();
      if (hasSettings) {
        this.db.prepare(
          'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) '
          + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
        ).run(String(key), String(value), now);
      } else {
        this.db.exec('CREATE TABLE IF NOT EXISTS app_usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
        this.db.prepare(
          'INSERT INTO app_usage_meta (key, value, updated_at) VALUES (?, ?, ?) '
          + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
        ).run(String(key), String(value), now);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, code: 'db', message: e.message };
    }
  }

  close() {
    if (this.ownsDb && this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }

  hasTables() {
    if (!this.db) return false;
    try {
      const rows = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('app_usage_logs', 'app_minute_usage')"
      ).all();
      return rows.length === 2;
    } catch {
      return false;
    }
  }

  ensureSchema() {
    if (this.readonly || !this.db) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_usage_logs (
        app_name TEXT NOT NULL,
        process_name TEXT NOT NULL,
        category TEXT NOT NULL,
        website TEXT NOT NULL DEFAULT '',
        duration_seconds REAL NOT NULL,
        record_date TEXT NOT NULL,
        PRIMARY KEY (process_name, website, record_date)
      );
      CREATE INDEX IF NOT EXISTS IX_app_usage_logs_date ON app_usage_logs(record_date);

      CREATE TABLE IF NOT EXISTS app_minute_usage (
        record_date TEXT NOT NULL,
        minute_of_day INTEGER NOT NULL,
        app_name TEXT NOT NULL,
        seconds REAL NOT NULL,
        PRIMARY KEY (record_date, minute_of_day, app_name)
      );
      CREATE INDEX IF NOT EXISTS IX_app_minute_usage_date ON app_minute_usage(record_date);
    `);
  }

  _guardWritable() {
    if (this.readonly || !this.db) {
      return { ok: false, code: 'readonly', message: '当前为只读模式，不能写入用机记录（需要 --allow-real-write）。' };
    }
    this.ensureSchema();
    return null;
  }

  flushBatch(usageEntries = [], minuteEntries = []) {
    const g = this._guardWritable();
    if (g) return g;
    if (!usageEntries.length && !minuteEntries.length) {
      return { ok: true, usageCount: 0, minuteCount: 0 };
    }
    const upsertUsage = this.db.prepare(`
      INSERT INTO app_usage_logs (app_name, process_name, category, website, duration_seconds, record_date)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(process_name, website, record_date) DO UPDATE SET
        duration_seconds = duration_seconds + excluded.duration_seconds,
        app_name = excluded.app_name,
        category = excluded.category
    `);
    const upsertMinute = this.db.prepare(`
      INSERT INTO app_minute_usage (record_date, minute_of_day, app_name, seconds)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(record_date, minute_of_day, app_name) DO UPDATE SET
        seconds = seconds + excluded.seconds
    `);

    let usageCount = 0;
    let minuteCount = 0;
    this.db.exec('BEGIN');
    try {
      for (const u of usageEntries) {
        const sec = Number(u.seconds) || 0;
        if (sec <= 0) continue;
        upsertUsage.run(
          String(u.appName || u.processName || 'unknown'),
          String(u.processName || u.appName || 'unknown'),
          String(u.category || 'Other'),
          String(u.website || ''),
          sec,
          String(u.recordDate)
        );
        usageCount += 1;
      }
      for (const m of minuteEntries) {
        const sec = Number(m.seconds) || 0;
        if (sec <= 0) continue;
        upsertMinute.run(
          String(m.recordDate),
          Number(m.minuteOfDay) | 0,
          String(m.appName || 'unknown'),
          sec
        );
        minuteCount += 1;
      }
      this.db.exec('COMMIT');
      return { ok: true, usageCount, minuteCount };
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      return { ok: false, code: 'db', message: e.message };
    }
  }

  getExistingDates() {
    if (!this.hasTables()) return new Set();
    const rows = this.db.prepare('SELECT DISTINCT record_date FROM app_usage_logs').all();
    return new Set(rows.map((r) => r.record_date));
  }

  getMinMinuteForDate(date) {
    if (!this.hasTables()) return null;
    const r = this.db.prepare('SELECT MIN(minute_of_day) AS minM FROM app_minute_usage WHERE record_date = ?').get(date);
    return r && r.minM != null ? Number(r.minM) : null;
  }

  /** 按日期替换并写入一批已过滤好的行（同一事务，不会重复翻倍）。 */
  importDates({ usageRows = [], minuteRows = [], overwriteDates = [] }) {
    const g = this._guardWritable();
    if (g) return g;

    const delUsage = this.db.prepare('DELETE FROM app_usage_logs WHERE record_date = ?');
    const delMinute = this.db.prepare('DELETE FROM app_minute_usage WHERE record_date = ?');
    const insUsage = this.db.prepare(`
      INSERT INTO app_usage_logs (app_name, process_name, category, website, duration_seconds, record_date)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(process_name, website, record_date) DO UPDATE SET
        duration_seconds = duration_seconds + excluded.duration_seconds,
        app_name = excluded.app_name,
        category = excluded.category
    `);
    const insMinute = this.db.prepare(`
      INSERT INTO app_minute_usage (record_date, minute_of_day, app_name, seconds)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(record_date, minute_of_day, app_name) DO UPDATE SET
        seconds = seconds + excluded.seconds
    `);

    this.db.exec('BEGIN');
    try {
      for (const d of overwriteDates) {
        delUsage.run(d);
        delMinute.run(d);
      }
      for (const u of usageRows) {
        if (!(u.seconds > 0)) continue;
        insUsage.run(u.appName, u.processName, u.category, u.website || '', u.seconds, u.recordDate);
      }
      for (const m of minuteRows) {
        if (!(m.seconds > 0)) continue;
        insMinute.run(m.recordDate, m.minuteOfDay | 0, m.appName, m.seconds);
      }
      this.db.exec('COMMIT');
      return { ok: true, usageCount: usageRows.length, minuteCount: minuteRows.length };
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      return { ok: false, code: 'db', message: e.message };
    }
  }

  getDateAppsDetailed(date) {
    if (!this.hasTables()) return [];
    const rows = this.db.prepare(`
      SELECT app_name, process_name, category, website, SUM(duration_seconds) AS total
      FROM app_usage_logs
      WHERE record_date = ?
      GROUP BY app_name, website
      ORDER BY total DESC
    `).all(date);

    const byApp = new Map();
    let grandTotal = 0;
    for (const r of rows) {
      const sec = Number(r.total) || 0;
      if (sec <= 0) continue;
      grandTotal += sec;
      const appName = r.app_name || r.process_name || 'unknown';
      let item = byApp.get(appName);
      if (!item) {
        item = {
          appName,
          processName: r.process_name || '',
          category: r.category || 'Other',
          categoryLabel: classifier.toDisplayCategory(r.category || 'Other'),
          color: colorForKey(appName),
          totalSeconds: 0,
          websites: [],
        };
        byApp.set(appName, item);
      }
      item.totalSeconds += sec;
      if (r.website) {
        item.websites.push({ website: r.website, totalSeconds: sec });
      }
    }

    const apps = [...byApp.values()].sort((a, b) => b.totalSeconds - a.totalSeconds);
    const colorMap = new Map();
    apps.forEach((a, idx) => {
      a.color = APP_PALETTE[idx % APP_PALETTE.length];
      colorMap.set(a.appName, a.color);
      a.websites.sort((x, y) => y.totalSeconds - x.totalSeconds);
      a.percent = grandTotal > 0 ? Math.round((a.totalSeconds / grandTotal) * 1000) / 10 : 0;
    });
    return { totalSeconds: grandTotal, apps, colorMap };
  }

  getDateCategories(date) {
    if (!this.hasTables()) return [];
    const rows = this.db.prepare(`
      SELECT CASE WHEN category IS NULL OR category = '' THEN 'Other' ELSE category END AS cat,
             SUM(duration_seconds) AS total
      FROM app_usage_logs
      WHERE record_date = ?
      GROUP BY cat
      ORDER BY total DESC
    `).all(date);
    const grand = rows.reduce((a, r) => a + (Number(r.total) || 0), 0);
    return rows.map((r) => {
      const sec = Number(r.total) || 0;
      const meta = classifier.categoryMeta(r.cat);
      return {
        category: r.cat,
        label: meta.label,
        color: meta.color,
        totalSeconds: sec,
        percent: grand > 0 ? Math.round((sec / grand) * 1000) / 10 : 0,
      };
    });
  }

  getDayTimeline(date, colorMap = null) {
    if (!this.hasTables()) {
      return { date, firstMinute: -1, lastMinute: -1, activeSeconds: 0, onlineSeconds: 0, idleSeconds: 0, segments: [] };
    }
    const raw = this.db.prepare(`
      SELECT minute_of_day AS minute, app_name AS appName, SUM(seconds) AS sec
      FROM app_minute_usage
      WHERE record_date = ?
      GROUP BY minute_of_day, app_name
      ORDER BY minute_of_day
    `).all(date);

    if (!raw.length) {
      return { date, firstMinute: -1, lastMinute: -1, activeSeconds: 0, onlineSeconds: 0, idleSeconds: 0, segments: [] };
    }

    const perMin = new Map();
    let first = 1440;
    let last = -1;
    let activeSeconds = 0;
    for (const r of raw) {
      const m = Number(r.minute);
      const s = Number(r.sec) || 0;
      if (m < 0 || m >= 1440 || s <= 0) continue;
      activeSeconds += s;
      if (m < first) first = m;
      if (m > last) last = m;
      const prev = perMin.get(m);
      if (!prev || s > prev.sec) perMin.set(m, { appName: r.appName, sec: s });
    }
    if (last < first) {
      return { date, firstMinute: -1, lastMinute: -1, activeSeconds: 0, onlineSeconds: 0, idleSeconds: 0, segments: [] };
    }

    const colorOf = (appName) => (colorMap && colorMap.get(appName)) || colorForKey(appName);
    const segments = [];
    let curApp = null;
    let segStart = first;
    for (let m = first; m <= last; m += 1) {
      const v = perMin.get(m);
      const app = v ? v.appName : '';
      if (app !== curApp) {
        if (curApp !== null) {
          segments.push({
            startMinute: segStart,
            endMinute: m - 1,
            minutes: m - segStart,
            appName: curApp,
            isIdleGap: curApp === '',
            color: curApp === '' ? null : colorOf(curApp),
          });
        }
        curApp = app;
        segStart = m;
      }
    }
    if (curApp !== null) {
      segments.push({
        startMinute: segStart,
        endMinute: last,
        minutes: last - segStart + 1,
        appName: curApp,
        isIdleGap: curApp === '',
        color: curApp === '' ? null : colorOf(curApp),
      });
    }

    const onlineSeconds = (last - first + 1) * 60;
    const idleSeconds = Math.max(0, onlineSeconds - activeSeconds);
    return { date, firstMinute: first, lastMinute: last, activeSeconds, onlineSeconds, idleSeconds, segments };
  }

  getRecentDaysTotals(days = 7, endDate = todayLocal()) {
    const startDate = addDays(endDate, -(days - 1));
    const totals = new Map();
    for (let i = 0; i < days; i += 1) totals.set(addDays(startDate, i), 0);
    if (this.hasTables()) {
      const rows = this.db.prepare(`
        SELECT record_date, SUM(duration_seconds) AS total
        FROM app_usage_logs
        WHERE record_date >= ? AND record_date <= ?
        GROUP BY record_date
      `).all(startDate, endDate);
      for (const r of rows) {
        if (totals.has(r.record_date)) totals.set(r.record_date, Number(r.total) || 0);
      }
    }
    const today = todayLocal();
    return [...totals.entries()].map(([date, totalSeconds]) => ({
      date,
      label: date === today ? '今天' : date.slice(5),
      isToday: date === today,
      totalSeconds,
    }));
  }

  getDateRange() {
    if (!this.hasTables()) return { minDate: null, maxDate: null, days: 0, totalSeconds: 0, usageRows: 0, minuteRows: 0 };
    const u = this.db.prepare(
      'SELECT MIN(record_date) AS minD, MAX(record_date) AS maxD, COUNT(DISTINCT record_date) AS days, COALESCE(SUM(duration_seconds), 0) AS total, COUNT(*) AS rows FROM app_usage_logs'
    ).get() || {};
    const m = this.db.prepare('SELECT COUNT(*) AS rows FROM app_minute_usage').get() || {};
    return {
      minDate: u.minD || null,
      maxDate: u.maxD || null,
      days: Number(u.days) || 0,
      totalSeconds: Number(u.total) || 0,
      usageRows: Number(u.rows) || 0,
      minuteRows: Number(m.rows) || 0,
    };
  }

  getOverview(opts = {}) {
    const date = opts.date || todayLocal();
    const { totalSeconds, apps, colorMap } = this.getDateAppsDetailed(date);
    const categories = this.getDateCategories(date);
    const timeline = this.getDayTimeline(date, colorMap);
    const trend = this.getRecentDaysTotals(7, todayLocal());
    const dateRange = this.getDateRange();
    return {
      date,
      todayTotalSeconds: totalSeconds,
      appCount: apps.length,
      topApp: apps[0] || null,
      apps,
      categories,
      timeline,
      trend,
      dateRange,
      readonly: this.readonly,
    };
  }

  getHistory({ mode = 'day', anchorDate = todayLocal() } = {}) {
    const today = todayLocal();
    const cleanMode = mode === 'week' || mode === 'month' ? mode : 'day';

    if (cleanMode === 'day') {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(anchorDate) ? anchorDate : today;
      const { totalSeconds, apps, colorMap } = this.getDateAppsDetailed(d);
      const categories = this.getDateCategories(d);
      const timeline = this.getDayTimeline(d, colorMap);
      return {
        mode: 'day',
        anchorDate: d,
        rangeLabel: d,
        isCurrentPeriod: d === today,
        totalSeconds,
        apps,
        categories,
        timeline,
        dailyBars: [],
      };
    }

    let from;
    let to;
    let rangeLabel;
    let isCurrentPeriod;
    if (cleanMode === 'week') {
      from = mondayOf(anchorDate);
      to = addDays(from, 6);
      rangeLabel = `本周（${from} 至 ${to}）`;
      if (mondayOf(today) !== from) rangeLabel = `${from} 至 ${to}`;
      isCurrentPeriod = from === mondayOf(today);
    } else {
      const ym = /^\d{4}-\d{2}/.test(anchorDate) ? anchorDate.slice(0, 7) : today.slice(0, 7);
      const nDays = daysInMonth(ym);
      from = `${ym}-01`;
      to = `${ym}-${pad2(nDays)}`;
      rangeLabel = `${ym} 月`;
      isCurrentPeriod = ym === today.slice(0, 7);
    }

    if (!this.hasTables()) {
      return {
        mode: cleanMode, anchorDate, from, to, rangeLabel, isCurrentPeriod,
        totalSeconds: 0, apps: [], categories: [], timeline: null, dailyBars: [],
      };
    }

    const appRows = this.db.prepare(`
      SELECT app_name, category, SUM(duration_seconds) AS total
      FROM app_usage_logs
      WHERE record_date >= ? AND record_date <= ?
      GROUP BY app_name
      ORDER BY total DESC
    `).all(from, to);

    const catRows = this.db.prepare(`
      SELECT CASE WHEN category IS NULL OR category = '' THEN 'Other' ELSE category END AS cat,
             SUM(duration_seconds) AS total
      FROM app_usage_logs
      WHERE record_date >= ? AND record_date <= ?
      GROUP BY cat
      ORDER BY total DESC
    `).all(from, to);

    const dayRows = this.db.prepare(`
      SELECT record_date, SUM(duration_seconds) AS total
      FROM app_usage_logs
      WHERE record_date >= ? AND record_date <= ?
      GROUP BY record_date
      ORDER BY record_date
    `).all(from, to);

    const totalSeconds = appRows.reduce((a, r) => a + (Number(r.total) || 0), 0);
    const apps = appRows.map((r, idx) => {
      const sec = Number(r.total) || 0;
      const cat = r.category || 'Other';
      return {
        appName: r.app_name,
        category: cat,
        categoryLabel: classifier.toDisplayCategory(cat),
        color: APP_PALETTE[idx % APP_PALETTE.length],
        totalSeconds: sec,
        percent: totalSeconds > 0 ? Math.round((sec / totalSeconds) * 1000) / 10 : 0,
      };
    });

    const categories = catRows.map((r) => {
      const sec = Number(r.total) || 0;
      const meta = classifier.categoryMeta(r.cat);
      return {
        category: r.cat,
        label: meta.label,
        color: meta.color,
        totalSeconds: sec,
        percent: totalSeconds > 0 ? Math.round((sec / totalSeconds) * 1000) / 10 : 0,
      };
    });

    const dayMap = new Map(dayRows.map((r) => [r.record_date, Number(r.total) || 0]));
    const dailyBars = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      dailyBars.push({
        date: d,
        label: d === today ? '今天' : (cleanMode === 'week' ? d.slice(5) : String(Number(d.slice(8, 10)))),
        totalSeconds: dayMap.get(d) || 0,
        isToday: d === today,
      });
    }

    return {
      mode: cleanMode,
      anchorDate,
      from,
      to,
      rangeLabel,
      isCurrentPeriod,
      totalSeconds,
      apps,
      categories,
      timeline: null,
      dailyBars,
    };
  }

  getReportSecondsToday(date = todayLocal()) {
    if (!this.hasTables()) return 0;
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(duration_seconds), 0) AS total
      FROM app_usage_logs
      WHERE record_date = ?
        AND (LOWER(website) LIKE '%deepseek%' OR LOWER(app_name) LIKE '%deepseek%' OR LOWER(process_name) LIKE '%deepseek%')
    `).get(date);
    return Number((row && row.total) || 0);
  }

  clearAll() {
    const g = this._guardWritable();
    if (g) return g;
    this.db.exec('DELETE FROM app_usage_logs; DELETE FROM app_minute_usage;');
    return { ok: true };
  }
}

module.exports = {
  UsageStore,
  REAL_DB,
  APP_PALETTE,
  todayLocal,
  addDays,
  mondayOf,
  colorForKey,
  isRealDbPath,
};

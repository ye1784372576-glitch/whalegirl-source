'use strict';

/* ===========================================================================
   历史用机数据导入器（移植自 MyTimeManager ToolsAwImporter.cs）
   ===========================================================================
   支持两类外部数据源：
     1. ActivityWatch SQLite（peewee-sqlite.v2.db / sqlite.db）：
        · 读 currentwindow + afkstatus 两个 bucket
        · 合并重叠的 not-afk 心跳区间，避免时长倍增
        · 窗口事件与 not-afk 区间求交集（排除挂机/锁屏时段）
        · 过滤锁屏/桌面噪音，按本地日历切到天 & 分钟桶
     2. MyTimeManager SQLite（time_manager.db）：
        · 读 UsageLogs & MinuteUsage 表，补全缺少的历史日期

   去重防翻倍：
     · 默认 fill-missing 模式：已经存在记录的过去日期直接跳过；
       今天（若尚未记录过实时分钟）则可按 AW 的截止时间切齐，已导入过的再次点击不重复累加。
     · 也支持 overwrite 模式：用历史源覆盖重写选定非今日日期（不翻倍）。
   =========================================================================== */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const classifier = require('./app-classifier');
const { todayLocal } = require('./usage-store');

const NOISE_PROCESSES = new Set([
  'lockapp', 'unknown', '', 'searchapp', 'shellexperiencehost',
]);

const pad2 = (n) => String(n).padStart(2, '0');

function parseAwTimestampMs(s) {
  if (!s) return NaN;
  const normalized = String(s).trim().replace(' ', 'T');
  return Date.parse(normalized);
}

function findAwDatabase(env = process.env) {
  const localAppData = env.LOCALAPPDATA || '';
  if (!localAppData) return null;
  const candidates = [
    path.join(localAppData, 'activitywatch', 'activitywatch', 'aw-server', 'peewee-sqlite.v2.db'),
    path.join(localAppData, 'activitywatch', 'aw-server', 'peewee-sqlite.v2.db'),
    path.join(localAppData, 'activitywatch', 'aw-server-rust', 'sqlite.db'),
  ];
  return candidates.find((p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  }) || null;
}

function findMyTimeManagerDatabases() {
  const projectRoot = path.join(os.homedir(), 'Desktop', '开发项目', 'MyTimeManager');
  const roots = [
    path.join(projectRoot, 'bin', 'Release', 'net8.0-windows', 'time_manager.db'),
    path.join(projectRoot, 'bin', 'Debug', 'net8.0-windows', 'time_manager.db'),
    path.join(projectRoot, 'time_manager.db'),
  ];
  const found = [];
  for (const p of roots) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 0) found.push({ path: p, size: st.size });
    } catch { /* skip */ }
  }
  return found;
}

function detectSources() {
  const awPath = findAwDatabase();
  const tmList = findMyTimeManagerDatabases();
  const out = { aw: null, myTimeManager: null };

  if (awPath) {
    try {
      const db = new DatabaseSync(awPath, { readOnly: true });
      const winB = db.prepare("SELECT key FROM bucketmodel WHERE type = 'currentwindow' ORDER BY key LIMIT 1").get();
      const afkB = db.prepare("SELECT key FROM bucketmodel WHERE type = 'afkstatus' ORDER BY key LIMIT 1").get();
      let minDate = null;
      let maxDate = null;
      let events = 0;
      if (winB) {
        const info = db.prepare('SELECT COUNT(*) AS c, MIN(timestamp) AS minT, MAX(timestamp) AS maxT FROM eventmodel WHERE bucket_id = ?').get(winB.key);
        events = Number(info.c) || 0;
        if (info.minT) minDate = todayLocal(new Date(parseAwTimestampMs(info.minT)));
        if (info.maxT) maxDate = todayLocal(new Date(parseAwTimestampMs(info.maxT)));
      }
      db.close();
      out.aw = { path: awPath, hasWindow: !!winB, hasAfk: !!afkB, events, minDate, maxDate };
    } catch (e) {
      out.aw = { path: awPath, error: e.message };
    }
  }

  for (const tm of tmList) {
    try {
      const db = new DatabaseSync(tm.path, { readOnly: true });
      const cols = db.prepare("PRAGMA table_info('UsageLogs')").all().map((c) => c.name);
      if (!cols.includes('ProcessName')) { db.close(); continue; }
      const info = db.prepare('SELECT COUNT(*) AS c, MIN(RecordDate) AS minD, MAX(RecordDate) AS maxD, COALESCE(SUM(DurationSeconds),0) AS sec FROM UsageLogs').get();
      db.close();
      out.myTimeManager = {
        path: tm.path,
        size: tm.size,
        rows: Number(info.c) || 0,
        minDate: info.minD || null,
        maxDate: info.maxD || null,
        hours: Math.round(((Number(info.sec) || 0) / 3600) * 10) / 10,
      };
      break;
    } catch { /* try next */ }
  }
  return out;
}

function mergeIntervals(intervals) {
  const sorted = intervals
    .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .sort((a, b) => a.start - b.start);
  if (!sorted.length) return [];
  const merged = [];
  let { start: cs, end: ce } = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    const { start: s, end: e } = sorted[i];
    if (s <= ce) {
      if (e > ce) ce = e;
    } else {
      merged.push({ start: cs, end: ce });
      cs = s;
      ce = e;
    }
  }
  merged.push({ start: cs, end: ce });
  return merged;
}

function parseWindowEvent(app, title) {
  const exeRaw = String(app || '').trim();
  const proc = exeRaw.toLowerCase().endsWith('.exe') ? exeRaw.slice(0, -4) : exeRaw;
  const exeLower = exeRaw.toLowerCase().endsWith('.exe') ? exeRaw.toLowerCase() : `${proc.toLowerCase()}.exe`;
  const displayName = classifier.friendlyName(exeLower) || (proc || exeRaw);
  const category = classifier.classify(proc);
  const website = classifier.isBrowser(exeLower, proc) ? classifier.extractWebsite(title) : '';
  return { processName: proc, exeName: exeLower, displayName, category, website, title: String(title || '') };
}

function accumulateInterval(startMs, endMs, ev, usageMap, minuteMap) {
  let totalSec = 0;
  let cur = startMs;
  while (cur < endMs) {
    const d = new Date(cur);
    const dayEndMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    const segEnd = Math.min(endMs, dayEndMs);
    const dateStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

    let p = cur;
    while (p < segEnd) {
      const pd = new Date(p);
      const minEndMs = new Date(pd.getFullYear(), pd.getMonth(), pd.getDate(), pd.getHours(), pd.getMinutes() + 1, 0, 0).getTime();
      const partEnd = Math.min(segEnd, minEndMs);
      const sec = (partEnd - p) / 1000;
      if (sec <= 0) break;

      const minuteOfDay = pd.getHours() * 60 + pd.getMinutes();
      const mKey = `${dateStr}\0${minuteOfDay}\0${ev.displayName}`;
      minuteMap.set(mKey, (minuteMap.get(mKey) || 0) + sec);

      const uKey = `${dateStr}\0${ev.processName}\0${ev.website}`;
      let acc = usageMap.get(uKey);
      if (!acc) {
        acc = {
          recordDate: dateStr,
          processName: ev.processName,
          website: ev.website,
          appName: ev.displayName,
          category: ev.category,
          seconds: 0,
        };
        usageMap.set(uKey, acc);
      }
      acc.seconds += sec;
      totalSec += sec;
      p = partEnd;
    }
    cur = segEnd;
  }
  return totalSec;
}

/**
 * 解析 ActivityWatch SQLite 为按天/按分钟行。
 * Pure-ish over file path so it can also be self-checked against synthetic AW SQLite fixtures!
 */
function extractFromActivityWatch(awDbPath, opts = {}) {
  const t0 = Date.now();
  const dbPath = awDbPath || findAwDatabase();
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error('没找到 ActivityWatch 数据库');
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let winEvs = [];
  let afkEvs = [];
  let windowBucketFound = false;
  let afkBucketFound = false;
  try {
    const winB = db.prepare("SELECT key FROM bucketmodel WHERE type = 'currentwindow' ORDER BY key LIMIT 1").get();
    const afkB = db.prepare("SELECT key FROM bucketmodel WHERE type = 'afkstatus' ORDER BY key LIMIT 1").get();
    windowBucketFound = !!winB;
    afkBucketFound = !!afkB;

    if (winB) {
      const rows = db.prepare('SELECT timestamp, duration, datastr FROM eventmodel WHERE bucket_id = ? ORDER BY timestamp').all(winB.key);
      for (const r of rows) {
        const start = parseAwTimestampMs(r.timestamp);
        const dur = Number(r.duration) || 0;
        if (!Number.isFinite(start) || dur <= 0) continue;
        let data;
        try { data = JSON.parse(r.datastr); } catch { continue; }
        const app = String((data && data.app) || '').trim();
        const title = String((data && data.title) || '');
        if (!app) continue;
        const ev = parseWindowEvent(app, title);
        ev.start = start;
        ev.end = start + dur * 1000;
        winEvs.push(ev);
      }
    }

    if (afkB) {
      const rows = db.prepare('SELECT timestamp, duration, datastr FROM eventmodel WHERE bucket_id = ? ORDER BY timestamp').all(afkB.key);
      for (const r of rows) {
        const start = parseAwTimestampMs(r.timestamp);
        const dur = Number(r.duration) || 0;
        if (!Number.isFinite(start) || dur <= 0) continue;
        let data;
        try { data = JSON.parse(r.datastr); } catch { continue; }
        if (data && data.status === 'not-afk') {
          afkEvs.push({ start, end: start + dur * 1000 });
        }
      }
    }
  } finally {
    db.close();
  }

  if (!winEvs.length) {
    return {
      usageRows: [],
      minuteRows: [],
      report: {
        databasePath: dbPath,
        windowBucketFound,
        afkBucketFound,
        windowHours: 0,
        notAfkHours: 0,
        keptHours: 0,
        days: 0,
        minDate: null,
        maxDate: null,
        elapsedMs: Date.now() - t0,
        message: 'ActivityWatch 库里没有窗口记录',
      },
    };
  }

  const notAfk = afkEvs.length
    ? mergeIntervals(afkEvs)
    : mergeIntervals(winEvs.map((e) => ({ start: e.start, end: e.end })));

  const windowHours = winEvs.reduce((a, e) => a + (e.end - e.start) / 3600000, 0);
  const notAfkHours = notAfk.reduce((a, e) => a + (e.end - e.start) / 3600000, 0);

  winEvs.sort((a, b) => a.start - b.start);

  const todayCutoffMs = Number.isFinite(opts.todayCutoffMs) ? opts.todayCutoffMs : null;
  const usageMap = new Map();
  const minuteMap = new Map();
  let cursor = 0;
  let keptSeconds = 0;

  for (const ev of winEvs) {
    if (NOISE_PROCESSES.has(ev.processName.toLowerCase())) continue;
    if (classifier.isDesktopShellNoise(ev.processName, ev.title)) continue;
    while (cursor < notAfk.length && notAfk[cursor].end <= ev.start) cursor += 1;

    for (let k = cursor; k < notAfk.length && notAfk[k].start < ev.end; k += 1) {
      const s = Math.max(ev.start, notAfk[k].start);
      let e = Math.min(ev.end, notAfk[k].end);
      if (todayCutoffMs != null && s < todayCutoffMs && e > todayCutoffMs) {
        // 允许跨过截断线，但只截取到截断线前
        e = todayCutoffMs;
      } else if (todayCutoffMs != null && s >= todayCutoffMs) {
        continue;
      }
      if (e <= s) continue;
      keptSeconds += accumulateInterval(s, e, ev, usageMap, minuteMap);
    }
  }

  const usageRows = [];
  for (const acc of usageMap.values()) {
    if (acc.seconds >= 1) usageRows.push(acc);
  }
  const minuteRows = [];
  for (const [k, seconds] of minuteMap.entries()) {
    if (seconds < 1) continue;
    const [recordDate, minStr, appName] = k.split('\0');
    minuteRows.push({ recordDate, minuteOfDay: Number(minStr), appName, seconds });
  }

  const dates = [...new Set(usageRows.map((r) => r.recordDate))].sort();
  return {
    usageRows,
    minuteRows,
    report: {
      databasePath: dbPath,
      windowBucketFound,
      afkBucketFound,
      windowHours: Math.round(windowHours * 10) / 10,
      notAfkHours: Math.round(notAfkHours * 10) / 10,
      keptHours: Math.round((keptSeconds / 3600) * 10) / 10,
      usageRows: usageRows.length,
      minuteRows: minuteRows.length,
      days: dates.length,
      minDate: dates[0] || null,
      maxDate: dates[dates.length - 1] || null,
      elapsedMs: Date.now() - t0,
      message: '解析完成',
    },
  };
}

function extractFromMyTimeManager(tmDbPath) {
  const t0 = Date.now();
  const list = tmDbPath ? [{ path: tmDbPath }] : findMyTimeManagerDatabases();
  const dbPath = list[0] && list[0].path;
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error('没找到 MyTimeManager 数据库（time_manager.db）');
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const usageRows = [];
  const minuteRows = [];
  try {
    const cols = db.prepare("PRAGMA table_info('UsageLogs')").all().map((c) => c.name);
    if (!cols.includes('ProcessName')) {
      throw new Error('这个 time_manager.db 结构过旧（缺少 ProcessName 列）');
    }
    for (const r of db.prepare('SELECT AppName, ProcessName, Category, Website, DurationSeconds, RecordDate FROM UsageLogs').all()) {
      const sec = Number(r.DurationSeconds) || 0;
      if (sec < 1) continue;
      usageRows.push({
        appName: r.AppName,
        processName: r.ProcessName,
        category: r.Category || classifier.classify(r.ProcessName),
        website: r.Website || '',
        seconds: sec,
        recordDate: r.RecordDate,
      });
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='MinuteUsage'").all();
    if (tables.length) {
      for (const r of db.prepare('SELECT RecordDate, MinuteOfDay, AppName, Seconds FROM MinuteUsage').all()) {
        const sec = Number(r.Seconds) || 0;
        if (sec < 1) continue;
        minuteRows.push({
          recordDate: r.RecordDate,
          minuteOfDay: Number(r.MinuteOfDay) | 0,
          appName: r.AppName,
          seconds: sec,
        });
      }
    }
  } finally {
    db.close();
  }

  const dates = [...new Set(usageRows.map((r) => r.recordDate))].sort();
  const totalSec = usageRows.reduce((a, r) => a + r.seconds, 0);
  return {
    usageRows,
    minuteRows,
    report: {
      databasePath: dbPath,
      keptHours: Math.round((totalSec / 3600) * 10) / 10,
      usageRows: usageRows.length,
      minuteRows: minuteRows.length,
      days: dates.length,
      minDate: dates[0] || null,
      maxDate: dates[dates.length - 1] || null,
      elapsedMs: Date.now() - t0,
      message: '解析完成',
    },
  };
}

/**
 * 把提取出来的历史数据按去重策略写进 UsageStore。
 * @param {import('./usage-store').UsageStore} usageStore
 * @param {object} opts { source:'aw'|'mytimemanager', filePath?, mode:'fill-missing'|'overwrite', liveSessionStartMs? }
 */
function importHistory(usageStore, opts = {}) {
  if (!usageStore) return { ok: false, code: 'no_store', message: '用机存储未初始化。' };
  if (usageStore.readonly) {
    return { ok: false, code: 'readonly', message: '真库只读模式：无法导入历史数据（需要 --allow-real-write）。' };
  }

  const source = opts.source === 'mytimemanager' ? 'mytimemanager' : 'aw';
  const mode = opts.mode === 'overwrite' ? 'overwrite' : 'fill-missing';
  const today = todayLocal();

  // 如果今天还没有导入过 AW 的今日段：哪怕实时采集器已经写了今天的后半段，
  // 我们也把截止到「今天实时启动那分钟之前」的 AW 数据补齐进来（绝不覆盖实时数据、也不重复导入）。
  let todayCutoffMs = null;
  const awTodayAlreadyDone = source === 'aw' && usageStore.getSetting('usage_aw_today_done') === today;
  if (source === 'aw' && !awTodayAlreadyDone) {
    const minMinToday = usageStore.getMinMinuteForDate(today);
    const liveMin = Number.isFinite(opts.liveSessionStartMs) ? (() => {
      const d = new Date(opts.liveSessionStartMs);
      return todayLocal(d) === today ? d.getHours() * 60 + d.getMinutes() : null;
    })() : null;
    const effectiveMin = [minMinToday, liveMin].filter((v) => v != null).sort((a, b) => a - b)[0];
    if (effectiveMin != null) {
      const now = new Date();
      todayCutoffMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(effectiveMin / 60), effectiveMin % 60, 0, 0).getTime();
    }
  }

  const extracted = source === 'mytimemanager'
    ? extractFromMyTimeManager(opts.filePath)
    : extractFromActivityWatch(opts.filePath, { todayCutoffMs });

  const existingDates = usageStore.getExistingDates();
  const pastSourceDates = [...new Set(extracted.usageRows.map((r) => r.recordDate))]
    .filter((d) => d < today)
    .sort();

  const targetDates = new Set();
  const overwriteDates = [];

  for (const d of pastSourceDates) {
    if (mode === 'overwrite') {
      targetDates.add(d);
      if (existingDates.has(d)) overwriteDates.push(d);
    } else if (!existingDates.has(d)) {
      targetDates.add(d);
    }
  }

  const hasTodayInSource = extracted.usageRows.some((r) => r.recordDate === today);
  if (hasTodayInSource) {
    if (source === 'aw' && !awTodayAlreadyDone) {
      targetDates.add(today);
    } else if (source === 'mytimemanager' && !existingDates.has(today)) {
      targetDates.add(today);
    }
  }

  const filteredUsage = extracted.usageRows.filter((r) => targetDates.has(r.recordDate));
  const filteredMinutes = extracted.minuteRows.filter((r) => targetDates.has(r.recordDate));

  if (!filteredUsage.length) {
    return {
      ok: true,
      skippedAll: true,
      writtenUsageRows: 0,
      writtenMinuteRows: 0,
      importedDays: 0,
      skippedDays: pastSourceDates.length + (hasTodayInSource ? 1 : 0),
      report: extracted.report,
      message: '这些日期在小督里都已经有了，已自动去重跳过（如需重算过去日期可选「覆盖已有日期」）。',
    };
  }

  const writeRes = usageStore.importDates({
    usageRows: filteredUsage,
    minuteRows: filteredMinutes,
    overwriteDates,
  });
  if (!writeRes.ok) return writeRes;

  if (source === 'aw' && targetDates.has(today)) {
    usageStore.setSetting('usage_aw_today_done', today);
  }

  const importedDates = [...targetDates].sort();
  return {
    ok: true,
    skippedAll: false,
    writtenUsageRows: writeRes.usageCount,
    writtenMinuteRows: writeRes.minuteCount,
    importedDays: importedDates.length,
    minImportedDate: importedDates[0] || null,
    maxImportedDate: importedDates[importedDates.length - 1] || null,
    overwrittenDays: overwriteDates.length,
    report: extracted.report,
    message: `成功导入 ${importedDates.length} 天用机记录（${importedDates[0]} ~ ${importedDates[importedDates.length - 1]}）`,
  };
}

module.exports = {
  findAwDatabase,
  findMyTimeManagerDatabases,
  detectSources,
  extractFromActivityWatch,
  extractFromMyTimeManager,
  importHistory,
  mergeIntervals,
  parseAwTimestampMs,
};

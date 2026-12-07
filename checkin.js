'use strict';

/* ===========================================================================
   打卡（连续天数 / 汇报率）—— 数据层 + 纯算法
   ===========================================================================
   「什么算打卡」的口径（**用户倾向，已写进界面**）：
     · 弹窗上点「**开始计时并关闭**」→ **算**（这一刻他确实去汇报了）
     · 点「稍后」→ **不算**（只是推后）
     · 直接关窗 → **不算**
   理由：这是"用户主动确认要去做汇报"的唯一动作；「稍后」是延后而非完成，
   直接关窗是忽略。口径必须**在界面上写出来**，否则数字没法自解释。

   ⚠️ 存储决定：**复用 `app_events`，不建新表**。依据（都核过，不是猜）：
     ① 表结构 `(id TEXT PK, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL)`
        —— 天然就是"事件流"，追加一条新 type 无需任何 schema 变更；
     ② **全工程没有读方**：PS 线 `storage\WhaleGirl.Storage.ps1` 只有 `Add-AppEvent`（INSERT），
        WPF 侧 `AppEventRepository` 的注释原文写着「全工程 grep 不到任何 app_events 的 SELECT
        或 DELETE 语句，PS 线是「只写不读」的事件流，因此这里不凭猜测补读方法」；
        唯一的 SELECT 出现在 WPF 自己的 `App.Verify.cs` 自检里（`WHERE type LIKE 'wgnet.probe%'`），
        是**类型前缀过滤**，不会被我们的新 type 误伤；
     ③ 既有 220 行是 `reminder.saved`(177)/`theme.changed`(23)/`timer.completed`(16)/
        `task.created`(3)/`timer.skipped`(1)，我们只**追加** `checkin.confirmed`，
        **不碰任何既有行**（不做 UPDATE/DELETE，也不迁移）。
     ⇒ 复用它的好处：与 WPF/PS 线同源、跨线可读、无需迁移；建新表反而多一份"第二条事件流"。

   ⚠️ 写闸门与其它 store 一致：**真库 + 未显式 allowRealWrite → 连可写连接都不建**，
   此时 `record()` 直接返回 `{ok:false, reason:'readonly'}`，**不抛异常**（打卡不该让弹窗崩），
   由调用方决定怎么提示。

   纯算法（rankDays / rate30）与 IO 分开导出，便于**脱离数据库单测**边界：
   跨天（凌晨 00:00 前后）、缺日、同一天多次、无历史。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const EVENT_TYPE = 'checkin.confirmed';

const pad = (n) => String(n).padStart(2, '0');
const nowIso = () => new Date().toISOString();

function newEventId() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 12; i += 1) s += hex[Math.floor(Math.random() * 16)];
  return `evt-${s}`;              // 形状与真库既有 `evt-xxxxxxxxxxxx` 一致
}

/** 本地日 'YYYY-MM-DD'（UTC 串 → 本地日历，绝不能切字符串）。 */
function localDayOf(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDays(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function todayLocal(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/* ---------------------------------------------------------------------------
   纯算法
   --------------------------------------------------------------------------- */

/**
 * 连续打卡天数。
 *
 * 口径（要能区分"今天已打卡 / 今天还没打卡"）：
 *   · 从**今天**往回数连续有打卡的天数；今天没打卡时，从**昨天**往回数。
 *     —— 这样"今天还没打卡"不会把昨天刚攒的 streak 清零（否则早上打开看到 0 天很打击人），
 *        同时用 `todayDone` 明确告诉界面"今天还差一次"。
 *   · 缺日即断。
 *
 * @param {string[]} dayList 有打卡的本地日（可重复、可乱序）
 * @param {Date} now
 * @returns {{days:number, todayDone:boolean, lastDay:string|null}}
 */
function streakOf(dayList, now = new Date()) {
  const set = new Set((dayList || []).filter(Boolean));
  const today = todayLocal(now);
  const todayDone = set.has(today);

  let cursor = todayDone ? today : addDays(today, -1);
  let days = 0;
  // 上限 4000 天，防脏数据造成死循环
  while (days < 4000 && set.has(cursor)) { days += 1; cursor = addDays(cursor, -1); }

  const sorted = [...set].sort();
  return { days, todayDone, lastDay: sorted.length ? sorted[sorted.length - 1] : null };
}

/**
 * 近 N 天汇报率。
 * 分母 = N（**含今天**的最近 N 个自然日，今天没打卡也算进去 —— 这才是"率"），
 * 分子 = 其中"那天有没有至少一次打卡"的天数（同一天多次只算一天）。
 * @returns {{hit:number, total:number, pct:number}}
 */
function rateOf(dayList, days = 30, now = new Date()) {
  const set = new Set((dayList || []).filter(Boolean));
  const today = todayLocal(now);
  let hit = 0;
  for (let i = 0; i < days; i += 1) if (set.has(addDays(today, -i))) hit += 1;
  return { hit, total: days, pct: Math.round((hit / days) * 100) };
}

/* ---------------------------------------------------------------------------
   IO
   --------------------------------------------------------------------------- */
class CheckinStore {
  /**
   * @param {string} dbPath
   * @param {object} opts {allowRealWrite=false, onLog}
   */
  constructor(dbPath, opts = {}) {
    this.dbPath = path.resolve(dbPath);
    this.isReal = this.dbPath.toLowerCase() === path.resolve(REAL_DB).toLowerCase();
    this.allowRealWrite = opts.allowRealWrite === true;
    this.onLog = opts.onLog || (() => {});
    // 硬闸门：真库 + 未显式开写 → 只读连接
    this.readonly = (this.isReal && !this.allowRealWrite) || opts.readonly === true;

    if (!fs.existsSync(this.dbPath)) throw new Error('库不存在：' + this.dbPath);
    if (opts.db) {
      this.db = opts.db;
      this._ownsDb = false;
    } else {
      this.db = new DatabaseSync(this.dbPath, { readOnly: this.readonly });
      this._ownsDb = true;
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
      if (!this.readonly) {
        try { this.db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
      }
    }
  }

  /** 记一次打卡。只读时**不抛**，返回原因。 */
  record(now = new Date(), extra = {}) {
    if (this.readonly) return { ok: false, reason: 'readonly' };
    const id = newEventId();
    // ⚠️ `created_at` 必须由**传入的 now** 推导，不能调 `new Date()`。
    //    踩过的真实 bug：这里原来写 `nowIso()`（取系统当前时刻），于是
    //    `record(new Date(2026,9,9))` 会把 10-09 的打卡**记成今天**，
    //    "连续 2 天"变成"1 天" —— 自检抓到的。
    //    `now.toISOString()` 会自然做本地→UTC 换算（本地 10-09 00:00 → 10-08T16:00Z），
    //    而读回来用 Date 解析再取本地日历，正好还原成 10-09，闭环一致。
    const created = now instanceof Date && !Number.isNaN(now.getTime())
      ? now.toISOString()
      : new Date().toISOString();
    const payload = JSON.stringify({ at: todayLocal(now), ...extra, version: 1 });
    try {
      this.db.prepare('INSERT INTO app_events(id, type, payload, created_at) VALUES(?, ?, ?, ?)')
        .run(id, EVENT_TYPE, payload, created);
      this.onLog(`打卡已记录：${id}（${EVENT_TYPE}，本地日 ${todayLocal(now)}）`);
      return { ok: true, id, type: EVENT_TYPE, at: todayLocal(now), created_at: created };
    } catch (e) {
      this.onLog(`打卡记录失败（不影响其它功能）：${e.message}`);
      return { ok: false, reason: 'error', error: e.message };
    }
  }

  /** 有打卡的本地日（同一天多次会给出多个相同值，由纯算法去重）。 */
  loggedDays() {
    try {
      const rows = this.db.prepare(
        `SELECT created_at FROM app_events WHERE type = ? ORDER BY created_at`
      ).all(EVENT_TYPE);
      return rows.map((r) => localDayOf(r.created_at)).filter(Boolean);
    } catch (e) {
      this.onLog(`读打卡失败：${e.message}`);
      return [];
    }
  }

  /** 汇总（一次取数算三样，避免重复查库）。 */
  summary(now = new Date(), windowDays = 30) {
    const days = this.loggedDays();
    const streak = streakOf(days, now);
    const rate = rateOf(days, windowDays, now);
    return {
      ...streak,
      rate,
      windowDays,
      totalDays: new Set(days).size,
      readonly: this.readonly,
    };
  }

  close() {
    if (this._ownsDb) {
      try { this.db && this.db.close(); } catch { /* 忽略 */ }
    }
  }
}

module.exports = {
  CheckinStore, REAL_DB, EVENT_TYPE,
  streakOf, rateOf, newEventId, localDayOf, addDays, todayLocal,
};

'use strict';

/* ===========================================================================
   focus-timer.js —— 真·专注计时器（主进程权威状态）
   ===========================================================================
   为什么需要它（这一版之前的事实）：
     番茄钟页原来的计时是**渲染层的一个 setInterval**，只改界面上的数字，
     到点弹一句「这一版不写库，所以不会被统计」。窗口最小化/切页就被节流，
     关掉窗口更是直接丢 —— 也就是说，「专注时间记录」这件事此前**根本没接上**。

   现在改成：
     · 状态机走 `timer-engine.js`（时间戳驱动：startedAt / targetEndAt，
       不靠"每秒 -1"，所以窗口隐藏、进程被节流、甚至重启都不会算歪）；
     · 权威状态在**主进程**，落 `timer_runtime.state_json`（延用真库既有形状）；
     · 完成时写一条 `timer_sessions`（completed=1 + actual_duration_ms），
       统计页按既有口径自然能读到；
     · 中途结束写 `completed=0 / completion_reason='abandoned'`（与真库既有 23 条
       一致，统计口径只算 completed=1，所以不会污染数据）。

   写闸门（与 checkin/task-store 完全一致）：
     真库 + 未显式 `--allow-real-write` → **只读连接**，计时可以跑，但不落库；
     状态里带 `writable:false`，界面会如实说「未开启写入，本轮不会记入统计」。
     绝不假装写成功。

   单实例语义：只有**持锁实例**才会实例化（见 main.js 的 startFocusService）。
   其余实例不跑计时，也就没有第二条 tick 流。
   =========================================================================== */

const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const engine = require('./timer-engine');

const MIN_MINUTES = 1;
const MAX_MINUTES = 180;
const VALID_PHASES = new Set(['focus', 'shortBreak', 'longBreak']);
const VALID_STATUS = new Set(['idle', 'running', 'paused']);

const clampMinutes = (n, dflt) => {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return dflt;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, v));
};

class FocusTimer {
  /**
   * @param {object} opts
   * @param {string} opts.dbPath
   * @param {boolean} opts.allowRealWrite
   * @param {(msg:string)=>void} [opts.log]
   * @param {(status:object)=>void} [opts.onChange]  状态变化（含每秒节拍之外的变化）
   * @param {(info:object)=>void} [opts.onComplete]  一轮结束（写库结果也在这里）
   * @param {()=>string|null} [opts.getTaskTitle]
   * @param {()=>object} [opts.getToday]
   */
  constructor(opts = {}) {
    this.dbPath = opts.dbPath || null;
    this.allowRealWrite = opts.allowRealWrite === true;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    this.onComplete = typeof opts.onComplete === 'function' ? opts.onComplete : () => {};
    this.getTaskTitle = typeof opts.getTaskTitle === 'function' ? opts.getTaskTitle : () => null;
    this.getToday = typeof opts.getToday === 'function' ? opts.getToday : () => ({ pomodoros: 0, minutes: 0 });

    this.db = opts.db || null;
    this._ownsDb = !opts.db;
    this.writable = opts.db ? (opts.writable === true && this.allowRealWrite) : false;
    this.state = null;
    this.opts = { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakEvery: 4 };
    this.ticker = null;
    this.lastTickSecond = null;

    this.open();
    this.readSettings();
    this.load();
  }

  /* ---------------------------------------------------------------- 存储 */

  open() {
    if (this.db) return;
    if (!this.dbPath) { this.log('[timer] 没有库路径 → 计时器不可用'); return; }
    try {
      this.db = new DatabaseSync(this.dbPath, { readOnly: !this.allowRealWrite });
      this._ownsDb = true;
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
      if (this.allowRealWrite) {
        try { this.db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
      }
      this.writable = this.allowRealWrite;
    } catch (e) {
      // 可写打开失败（被占用/权限）→ 退回只读，计时照跑、不落库；必须留痕。
      this.log(`[timer] 可写打开失败（${e.message}）→ 退回只读`);
      try {
        this.db = new DatabaseSync(this.dbPath, { readOnly: true });
        this._ownsDb = true;
        try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
        this.writable = false;
      } catch (e2) {
        this.log(`[timer] 只读打开也失败：${e2.message}`);
        this.db = null;
        this.writable = false;
      }
    }
  }

  readSettings() {
    if (!this.db) return;
    try {
      const rows = this.db.prepare('SELECT key, value FROM settings').all();
      const get = (k, d) => {
        const r = rows.find((x) => x.key === k);
        const v = r ? Number(r.value) : NaN;
        return Number.isFinite(v) && v > 0 ? v : d;
      };
      this.opts = {
        focusMinutes: clampMinutes(get('focusMinutes', 25), 25),
        shortBreakMinutes: clampMinutes(get('shortBreakMinutes', 5), 5),
        longBreakMinutes: clampMinutes(get('longBreakMinutes', 15), 15),
        longBreakEvery: Math.min(12, Math.max(2, Math.round(get('longBreakEvery', 4)))),
      };
    } catch (e) {
      this.log(`[timer] 读 settings 失败（用出厂节奏）：${e.message}`);
    }
  }

  readRuntimeState() {
    if (!this.db) return null;
    try {
      const row = this.db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
      if (!row || !row.state_json) return null;
      const st = JSON.parse(row.state_json);
      return st && typeof st === 'object' ? st : null;
    } catch (e) {
      this.log(`[timer] 读 timer_runtime 失败：${e.message}`);
      return null;
    }
  }

  load() {
    const raw = this.readRuntimeState();
    this.state = this.normalize(raw);
    if (raw && raw.taskId) this.state.taskId = String(raw.taskId);
    if (this.state.status === 'running') {
      const left = engine.remainingMs(this.state, Date.now());
      if (left <= 0) {
        // 关机/休眠期间到点：按"到点那一刻结束"结算，而不是把睡眠时间算成专注。
        this.log('[timer] 启动时发现上一轮已过点 → 立即结算');
        this.finish(this.state.targetEndAt || Date.now(), 'restored');
      } else {
        this.log(`[timer] 恢复运行中的专注（剩 ${Math.ceil(left / 1000)} 秒）`);
        this.startTicker();
      }
    }
  }

  normalize(raw) {
    const base = engine.newState({ focusMinutes: this.opts.focusMinutes });
    const st = { ...base, ...(raw || {}) };
    if (!VALID_STATUS.has(st.status)) st.status = 'idle';
    if (!VALID_PHASES.has(st.phase)) st.phase = 'focus';
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    st.durationMs = Math.max(60000, num(st.durationMs, this.opts.focusMinutes * 60000));
    st.remainingMs = Math.max(0, num(st.remainingMs, st.durationMs));
    st.focusCount = Math.max(0, Math.round(num(st.focusCount, 0)));
    st.unboundFocusCount = Math.max(0, Math.round(num(st.unboundFocusCount, 0)));
    st.taskId = st.taskId ? String(st.taskId) : null;
    st.lastFocusTaskId = st.lastFocusTaskId ? String(st.lastFocusTaskId) : null;
    st.sessionId = st.sessionId ? String(st.sessionId) : null;
    st.startedAt = Number.isFinite(Number(st.startedAt)) && st.startedAt ? Number(st.startedAt) : null;
    st.targetEndAt = Number.isFinite(Number(st.targetEndAt)) && st.targetEndAt ? Number(st.targetEndAt) : null;
    // 状态自洽：running 必须有 targetEndAt；paused 必须有 remainingMs；idle 不该带时间戳
    if (st.status === 'running' && !st.targetEndAt) st.status = 'idle';
    if (st.status === 'paused' && st.remainingMs <= 0) st.status = 'idle';
    if (st.status === 'idle') { st.startedAt = null; st.targetEndAt = null; st.sessionId = null; }
    if (st.status !== 'running') st.targetEndAt = null;
    // 很久以前留下的"休息待开始"（隔夜/隔天）没有意义：回到专注，
    // 免得第二天打开程序先看到一个 5 分钟的休息。
    if (st.status === 'idle' && st.phase !== 'focus'
        && (!st.updatedAt || Date.now() - Number(st.updatedAt) > 2 * 3600 * 1000)) {
      st.phase = 'focus';
      st.durationMs = this.opts.focusMinutes * 60000;
      st.remainingMs = st.durationMs;
    }
    return st;
  }

  /**
   * 写回 timer_runtime —— **必须合并**：这张表还被 task-store 用来存"当前选中任务"，
   * 整份覆写会把选中项抹掉（task-store 里已有同一教训）。
   */
  persist() {
    if (!this.db) return false;
    if (!this.writable) return false;
    try {
      const prev = this.readRuntimeState() || {};
      const next = { ...prev, ...this.state, updatedAt: Date.now() };
      // 只保留引擎字段，别把外部乱七八糟的键越带越多
      this.db.prepare(
        `INSERT INTO timer_runtime (slot, state_json, updated_at) VALUES ('main', ?, ?)
         ON CONFLICT(slot) DO UPDATE SET state_json = excluded.state_json,
                                         updated_at = excluded.updated_at`
      ).run(JSON.stringify(next), new Date().toISOString());
      return true;
    } catch (e) {
      this.log(`[timer] 写 timer_runtime 失败：${e.message}`);
      return false;
    }
  }

  /** 写一条 timer_sessions。返回 true=真写进去了；false=没写（只读/失败）。 */
  insertSession(session) {
    if (!this.db || !this.writable) return false;
    try {
      // 同一轮被两个实例同时结算时，sessionId 相同 → 只落一条（幂等）
      const sql = engine.INSERT_SESSION_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO');
      this.db.prepare(sql).run(session);
      this.log(`[timer] 会话已落库：${session.id} ${session.phase} `
        + `${Math.round((session.actual_duration_ms || 0) / 60000)} 分钟 completed=${session.completed}`);
      return true;
    } catch (e) {
      this.log(`[timer] 写 timer_sessions 失败：${e.message}`);
      return false;
    }
  }

  /* ---------------------------------------------------------------- 状态 */

  status() {
    const st = this.state;
    const now = Date.now();
    const remainingMs = st ? engine.remainingMs(st, now) : 0;
    let taskTitle = null;
    if (st && st.taskId) {
      try { taskTitle = this.getTaskTitle(st.taskId) || null; } catch { taskTitle = null; }
    }
    const today = (() => { try { return this.getToday(); } catch { return { pomodoros: 0, minutes: 0 }; } })();
    return {
      ok: !!st,
      writable: this.writable,
      dbReady: !!this.db,
      status: st ? st.status : 'idle',
      phase: st ? st.phase : 'focus',
      minutes: Math.round((st ? st.durationMs : this.opts.focusMinutes * 60000) / 60000),
      durationMs: st ? st.durationMs : this.opts.focusMinutes * 60000,
      remainingMs,
      elapsedMs: st ? Math.max(0, st.durationMs - remainingMs) : 0,
      startedAt: st ? st.startedAt : null,
      targetEndAt: st ? st.targetEndAt : null,
      taskId: st ? st.taskId : null,
      taskTitle,
      focusCount: st ? st.focusCount : 0,
      phaseMinutes: {
        focus: this.opts.focusMinutes,
        shortBreak: this.opts.shortBreakMinutes,
        longBreak: this.opts.longBreakMinutes,
        longBreakEvery: this.opts.longBreakEvery,
      },
      today,
    };
  }

  startTicker() {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.tick(), 1000);
    if (this.ticker && typeof this.ticker.unref === 'function') this.ticker.unref();
  }

  stopTicker() {
    if (this.ticker) { clearInterval(this.ticker); this.ticker = null; }
  }

  tick() {
    const st = this.state;
    if (!st || st.status !== 'running') { this.stopTicker(); return; }
    const now = Date.now();
    // 每 5 秒推一次"节拍"，界面/Tray 靠时间戳自己插值，不需要每秒 IPC
    const sec = Math.floor(now / 1000);
    if (this.lastTickSecond !== null && sec - this.lastTickSecond >= 5) {
      this.lastTickSecond = sec;
      this.onChange({ cause: 'tick' });
    } else if (this.lastTickSecond === null) {
      this.lastTickSecond = sec;
    }
    if (now >= st.targetEndAt) {
      // 用 targetEndAt 作为结算时刻：休眠/卡顿都不会把睡眠算成专注
      this.finish(st.targetEndAt, 'completed');
    }
  }

  /* ---------------------------------------------------------------- 动作 */

  start({ minutes, taskId, phase } = {}) {
    if (!this.state) return { ok: false, code: 'no_db', message: '数据库未连接，计时器不可用。' };
    const st = this.state;
    if (st.status === 'running') {
      return { ok: false, code: 'running', message: '已经在计时了。', status: this.status() };
    }
    if (st.status === 'paused') {
      // 暂停中点"开始"= 继续
      return this.resume();
    }
    const nextPhase = VALID_PHASES.has(phase) ? phase : 'focus';
    const dflt = nextPhase === 'focus' ? this.opts.focusMinutes
      : nextPhase === 'shortBreak' ? this.opts.shortBreakMinutes : this.opts.longBreakMinutes;
    const mins = clampMinutes(minutes, dflt);
    // 没显式给 taskId（例：从托盘菜单直接开始）时，要以**库里的选中项**为准：
    // TaskStore 把选中项合并写在 timer_runtime.taskId，而本实例的内存状态可能是旧的。
    let baseTask = taskId;
    if (baseTask === undefined) {
      const fresh = this.readRuntimeState();
      if (fresh && fresh.taskId) baseTask = String(fresh.taskId);
    }
    const targetTask = baseTask === undefined ? st.taskId : (baseTask ? String(baseTask) : null);
    const r = engine.start({ ...st, phase: nextPhase, taskId: targetTask }, {
      focusMinutes: nextPhase === 'focus' ? mins : this.opts.focusMinutes,
      shortBreakMinutes: nextPhase === 'shortBreak' ? mins : this.opts.shortBreakMinutes,
      longBreakMinutes: nextPhase === 'longBreak' ? mins : this.opts.longBreakMinutes,
      longBreakEvery: this.opts.longBreakEvery,
      taskId: targetTask,
      nowMs: Date.now(),
    });
    // 会话 id 与真库既有风格一致：sess- + 12 位十六进制（引擎自己生成的是 base36，这里替换掉）
    const sessionId = `sess-${randomBytes(6).toString('hex')}`;
    this.state = this.normalize({ ...r.state, sessionId });
    this.state.taskId = targetTask;
    const persisted = this.persist();
    this.startTicker();
    this.lastTickSecond = Math.floor(Date.now() / 1000);
    this.onChange({ cause: 'start' });
    return { ok: true, persisted, status: this.status() };
  }

  pause() {
    const st = this.state;
    if (!st || st.status !== 'running') return { ok: false, code: 'not_running', message: '当前没有在计时。' };
    const r = engine.pause(st, Date.now());
    this.state = this.normalize(r.state);
    this.state.remainingMs = r.state.remainingMs;      // normalize 会保留，但这行让意图明确
    this.stopTicker();
    const persisted = this.persist();
    this.onChange({ cause: 'pause' });
    return { ok: true, persisted, status: this.status() };
  }

  resume() {
    const st = this.state;
    if (!st || st.status !== 'paused') return { ok: false, code: 'not_paused', message: '当前不是暂停状态。' };
    const r = engine.start(st, {
      focusMinutes: Math.round(st.durationMs / 60000),
      nowMs: Date.now(),
    });
    this.state = this.normalize(r.state);
    this.state.targetEndAt = r.state.targetEndAt;
    this.state.startedAt = r.state.startedAt;
    const persisted = this.persist();
    this.startTicker();
    this.lastTickSecond = Math.floor(Date.now() / 1000);
    this.onChange({ cause: 'resume' });
    return { ok: true, persisted, status: this.status() };
  }

  /**
   * 结束本轮。专注阶段已过 60 秒 → 记一条 abandoned（与真库既有口径一致）；
   * 不足 60 秒就当误触，不落库。休息阶段直接丢，不记。
   */
  stop() {
    const st = this.state;
    if (!st || (st.status !== 'running' && st.status !== 'paused')) {
      return { ok: false, code: 'not_active', message: '当前没有进行中的计时。' };
    }
    const now = Date.now();
    const elapsed = st.startedAt ? Math.max(0, now - st.startedAt) : 0;
    let recorded = false;
    let sessionId = null;
    if (st.phase === 'focus' && elapsed >= 60000) {
      sessionId = st.sessionId || `sess-${now.toString(36)}`;
      recorded = this.insertSession({
        id: sessionId,
        task_id: st.taskId || null,
        phase: 'focus',
        started_at: new Date(st.startedAt || now).toISOString(),
        ended_at: new Date(now).toISOString(),
        duration_ms: st.durationMs,
        actual_duration_ms: elapsed,
        completed: 0,
        completion_reason: 'abandoned',
        created_at: new Date(st.startedAt || now).toISOString(),
        updated_at: new Date(now).toISOString(),
      });
      if (!recorded) sessionId = null;
    }
    this.state = {
      ...st,
      status: 'idle',
      remainingMs: engine.durationFor(st.phase, {
        focusMinutes: Math.round(st.durationMs / 60000),
        shortBreakMinutes: this.opts.shortBreakMinutes,
        longBreakMinutes: this.opts.longBreakMinutes,
      }),
      startedAt: null,
      targetEndAt: null,
      sessionId: null,
      updatedAt: now,
    };
    this.stopTicker();
    const persisted = this.persist();
    this.onChange({ cause: 'stop' });
    this.log(`[timer] 本轮结束（${recorded ? '已记 abandoned' : '未落库'}）`);
    return {
      ok: true, recorded, persisted, sessionId,
      minutes: Math.round(elapsed / 60000),
      status: this.status(),
    };
  }

  /** 跳过休息：把 idle 的休息阶段拨回专注（用户可以立刻再开一轮专注）。 */
  skipToFocus() {
    const st = this.state;
    if (!st || st.status !== 'idle') return { ok: false, code: 'not_idle', message: '计时中不能跳过休息。' };
    if (st.phase === 'focus') return { ok: false, code: 'not_break', message: '当前不在休息。' };
    const dur = this.opts.focusMinutes * 60000;
    this.state = {
      ...st,
      phase: 'focus',
      durationMs: dur,
      remainingMs: dur,
      startedAt: null,
      targetEndAt: null,
      sessionId: null,
      updatedAt: Date.now(),
    };
    const persisted = this.persist();
    this.onChange({ cause: 'skip' });
    return { ok: true, persisted, status: this.status() };
  }

  /** 到点结算：落一条 completed=1，切到休息 phase，状态回 idle。 */
  finish(atMs, cause = 'completed') {
    if (!this.state) return;
    const now = Date.now();
    const at = Number.isFinite(Number(atMs)) ? Number(atMs) : now;
    const st = this.state;
    // 结算时刻不超过计划终点 —— 否则 slept 的时间会被算成专注
    const capped = Math.min(at, now);
    const r = engine.finish({ ...st, targetEndAt: st.targetEndAt || capped }, {
      focusMinutes: this.opts.focusMinutes,
      shortBreakMinutes: this.opts.shortBreakMinutes,
      longBreakMinutes: this.opts.longBreakMinutes,
      longBreakEvery: this.opts.longBreakEvery,
    }, capped);
    const session = r.session;
    const wrote = session ? this.insertSession(session) : false;
    this.state = this.normalize(r.state);
    this.state.taskId = st.taskId;                     // 保留选中任务
    this.state.focusCount = r.state.focusCount;
    this.state.lastFocusTaskId = r.state.lastFocusTaskId;
    this.stopTicker();
    const persisted = this.persist();
    const taskTitle = st.taskId ? (this.getTaskTitle(st.taskId) || null) : null;
    const minutes = Math.round((session ? session.actual_duration_ms : st.durationMs) / 60000);
    this.log(`[timer] 一轮结束：${st.phase} ${minutes} 分钟（${wrote ? '已记入统计' : '未写库'}）`);
    this.onChange({ cause: 'finish' });
    this.onComplete({
      phase: st.phase,
      nextPhase: r.state.phase,
      minutes,
      taskTitle,
      wrote,
      writable: this.writable,
      sessionId: session ? session.id : null,
      persisted,
      cause,
    });
  }

  close() {
    this.stopTicker();
    if (this._ownsDb) {
      try { this.db && this.db.close(); } catch { /* 忽略 */ }
    }
    this.db = null;
  }
}

module.exports = { FocusTimer, clampMinutes, MIN_MINUTES, MAX_MINUTES };

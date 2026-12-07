'use strict';

/* ===========================================================================
   番茄钟储能（阶段 5d）—— 把 timer-engine 的状态落到 timer_runtime / timer_sessions
   ===========================================================================
   **权威计时在 main 进程**，理由见 main.js 里同一段注释：
     renderer 的定时器会被 Electron 后台节流（窗口最小化/失焦就降频），
     拿它当权威会导致「最小化一会儿，回来发现番茄少走了几分钟」——
     这与阶段 3「提醒调度必须放 main」是同一个理由。
   所以：renderer 只负责画；main 持有状态、按时间戳算剩余、到点写库。

   本模块不抛异常给 UI：库里写失败只记一行日志（真库只读时就是这种情况），
   计时本身照跑 —— 用户不该因为"存不进去"就用不了计时器。
   =========================================================================== */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const T = require('./timer-engine');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

class TimerStore {
  /**
   * @param {string} dbPath
   * @param {object} opts {allowRealWrite=false, onLog}
   */
  constructor(dbPath, opts = {}) {
    this.dbPath = path.resolve(dbPath);
    this.isReal = this.dbPath.toLowerCase() === path.resolve(REAL_DB).toLowerCase();
    this.allowRealWrite = opts.allowRealWrite === true;
    this.onLog = opts.onLog || (() => {});
    this.db = null;
    this.writable = false;

    if (!fs.existsSync(this.dbPath)) { this.onLog('timer: 库不存在，计时不落库'); return; }

    // 读连接始终可用；写连接只在「副本」或「显式开写」时建
    const wantWrite = !this.isReal || this.allowRealWrite;
    try {
      if (wantWrite) {
        this.db = new DatabaseSync(this.dbPath);          // 可写
        try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* ignore */ }
        this.writable = true;
      } else {
        this.db = new DatabaseSync(this.dbPath, { readOnly: true });
        this.writable = false;
        this.onLog('timer: 真库只读 → 计时照跑但不落库（要落库需显式 allowRealWrite）');
      }
    } catch (e) {
      this.onLog('timer: 打开库失败 ' + e.message);
      this.db = null;
    }
  }

  /** 保存运行时快照（timer_runtime 恒 1 行）。 */
  saveRuntime(state) {
    if (!this.db || !this.writable) return false;
    try {
      this.db.prepare(T.UPSERT_RUNTIME_SQL).run({
        state_json: JSON.stringify(state),
        updated_at: new Date(state.updatedAt || Date.now()).toISOString(),
      });
      return true;
    } catch (e) { this.onLog('timer: 写 timer_runtime 失败 ' + e.message); return false; }
  }

  /** 完成一轮 → 写一条 session。 */
  saveSession(session) {
    if (!this.db || !this.writable) return false;
    try {
      this.db.prepare(T.INSERT_SESSION_SQL).run(session);
      return true;
    } catch (e) { this.onLog('timer: 写 timer_sessions 失败 ' + e.message); return false; }
  }

  /** 启动时读回上次快照（进程重启不丢状态）。 */
  loadRuntime() {
    if (!this.db) return null;
    try {
      const row = this.db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
      return row ? JSON.parse(row.state_json) : null;
    } catch { return null; }
  }

  counts() {
    if (!this.db) return null;
    try {
      return {
        sessions: this.db.prepare('SELECT COUNT(*) c FROM timer_sessions').get().c,
        runtime: this.db.prepare('SELECT COUNT(*) c FROM timer_runtime').get().c,
      };
    } catch { return null; }
  }

  close() { try { this.db && this.db.close(); } catch { /* ignore */ } }
}

/**
 * 计时驱动：持有权威状态，按时间戳推进，到点结算。
 * @param {TimerStore} store
 * @param {object} opts {opts:引擎配置, now:()=>ms, tickMs}
 */
class TimerDriver {
  constructor(store, opts = {}) {
    this.store = store;
    this.opts = opts.opts || {};
    this.now = opts.now || (() => Date.now());
    this.tickMs = opts.tickMs || 1000;
    this.state = store.loadRuntime() || T.newState(this.opts);
    // 重启后若上次是 running，按时间戳继续（这就是"按时间戳计时"的好处）
    if (this.state.status === 'running' && !this.state.targetEndAt) {
      this.state = { ...this.state, status: 'idle', remainingMs: T.durationFor(this.state.phase, this.opts) };
    }
    this.timer = null;
    this.onTick = opts.onTick || (() => {});
    this.lastSession = null;
  }

  remaining() { return T.remainingMs(this.state, this.now()); }

  snapshot() {
    return {
      ...this.state,
      remainingMs: this.remaining(),
      serverNowMs: this.now(),
    };
  }

  start(taskId) {
    const r = T.start(this.state, { ...this.opts, taskId, nowMs: this.now() });
    this.state = r.state;
    this.store.saveRuntime(this.state);
    this._ensureTimer();
    return this.snapshot();
  }

  pause() {
    const r = T.pause(this.state, this.now());
    this.state = r.state;
    this.store.saveRuntime(this.state);
    this._stopTimer();
    return this.snapshot();
  }

  skip() {
    const r = T.skip(this.state, this.now());
    this.state = r.state;
    this.store.saveRuntime(this.state);
    this._stopTimer();
    return this.snapshot();
  }

  reset() {
    const r = T.reset(this.state, this.opts, this.now());
    this.state = r.state;
    this.store.saveRuntime(this.state);
    this._stopTimer();
    return this.snapshot();
  }

  /** 一轮到点：结算 + 落库。 */
  complete() {
    const r = T.finish(this.state, this.opts, this.now());
    this.state = r.state;
    this.lastSession = r.session;
    this.store.saveSession(r.session);
    this.store.saveRuntime(this.state);
    this._stopTimer();
    return { state: this.snapshot(), session: r.session, nextPhase: r.nextPhase };
  }

  /** 手动推一拍（自检用；生产由 setInterval 调）。 */
  tick() {
    if (this.state.status !== 'running') return { completed: false, state: this.snapshot() };
    const left = this.remaining();
    if (left <= 0) return { completed: true, ...this.complete() };
    this.store.saveRuntime({ ...this.state, remainingMs: left, updatedAt: this.now() });
    return { completed: false, state: this.snapshot() };
  }

  _ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const r = this.tick();
      this.onTick(r);
    }, this.tickMs);
    // 别让这个 interval 拽住事件循环 —— 自检脚本跑完要能自己退出
    // （踩过：忘了 unref，node 跑完 9 条用例还挂在那里，被当成超时丢到后台）。
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  _stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  stop() { this._stopTimer(); }
}

module.exports = { TimerStore, TimerDriver, REAL_DB };

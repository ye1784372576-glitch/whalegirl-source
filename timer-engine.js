'use strict';

/* ===========================================================================
   番茄钟计时引擎（阶段 5d）
   ===========================================================================
   字段名与状态机**照真库 `timer_runtime.state_json` 的既有形状**（副本库实测）：
     {"status":"idle","phase":"focus","taskId":null,"startedAt":null,"targetEndAt":null,
      "durationMs":1500000,"remainingMs":1500000,"focusCount":0,"unboundFocusCount":0,
      "lastFocusTaskId":null,"sessionId":null,"updatedAt":1791266892880}
   计时**按时间戳**（startedAt / targetEndAt）而不是按"每秒 -1"：
   窗口最小化、进程被节流、甚至重启，都不会把剩余时间算歪。

   timer_sessions 的写入口径（对齐统计口径）：phase ∈ focus|shortBreak|longBreak，
   完成时 completed=1 且 actual_duration_ms 记**真实经过**的毫秒。
   =========================================================================== */

const PHASES = { focus: 'focus', shortBreak: 'shortBreak', longBreak: 'longBreak' };

/** 剩余毫秒（按时间戳算，不靠累减）。 */
function remainingMs(state, nowMs) {
  if (state.status !== 'running' || !state.targetEndAt) return state.remainingMs;
  return Math.max(0, state.targetEndAt - nowMs);
}

function newState(opts = {}) {
  const focusMinutes = Number(opts.focusMinutes) || 25;
  return {
    status: 'idle',
    phase: PHASES.focus,
    taskId: null,
    startedAt: null,
    targetEndAt: null,
    durationMs: focusMinutes * 60000,
    remainingMs: focusMinutes * 60000,
    focusCount: 0,
    unboundFocusCount: 0,
    lastFocusTaskId: null,
    sessionId: null,
    updatedAt: Date.now(),
  };
}

function durationFor(phase, opts = {}) {
  const m = phase === PHASES.shortBreak ? (Number(opts.shortBreakMinutes) || 5)
    : phase === PHASES.longBreak ? (Number(opts.longBreakMinutes) || 15)
      : (Number(opts.focusMinutes) || 25);
  return m * 60000;
}

/**
 * 开始（或从暂停继续）。返回新状态 + 是否开了新会话。
 * @param {object} state
 * @param {object} opts {focusMinutes,shortBreakMinutes,longBreakMinutes,longBreakEvery,taskId,nowMs}
 */
function start(state, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const s = { ...state, updatedAt: nowMs };
  if (s.status === 'paused') {
    // 从暂停继续：按剩余时间重算 targetEndAt（暂停期间不流逝）
    s.status = 'running';
    s.targetEndAt = nowMs + s.remainingMs;
    s.startedAt = s.startedAt || nowMs;
    return { state: s, startedSession: false };
  }
  const taskId = opts.taskId !== undefined ? opts.taskId : s.taskId;
  s.taskId = taskId || null;
  s.phase = s.phase || PHASES.focus;
  const dur = durationFor(s.phase, opts);
  s.durationMs = dur;
  s.remainingMs = dur;
  s.status = 'running';
  s.startedAt = nowMs;
  s.targetEndAt = nowMs + dur;
  // 会话 id：与真库既有风格一致（不带前缀，仅时间戳+随机）
  s.sessionId = `sess-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return { state: s, startedSession: true };
}

/** 暂停：把剩余时间冻结下来。 */
function pause(state, nowMs = Date.now()) {
  if (state.status !== 'running') return { state, changed: false };
  const left = remainingMs(state, nowMs);
  return { state: { ...state, status: 'paused', remainingMs: left, targetEndAt: null, updatedAt: nowMs }, changed: true };
}

/** 跳过本轮：结束当前 phase，不计完成。 */
function skip(state, nowMs = Date.now()) {
  return { state: { ...state, status: 'idle', remainingMs: durationFor(state.phase), targetEndAt: null, startedAt: null, sessionId: null, updatedAt: nowMs }, changed: true };
}

function reset(state, opts = {}, nowMs = Date.now()) {
  return { state: { ...state, status: 'idle', remainingMs: durationFor(state.phase, opts), targetEndAt: null, startedAt: null, sessionId: null, updatedAt: nowMs }, changed: true };
}

/**
 * 到点结算：产出一条 timer_sessions 记录 + 决定下一个 phase。
 *
 * ⚠️ 列必须齐全：真库 `timer_sessions` 有 **created_at / updated_at 两个 NOT NULL**，
 *    漏了会直接 `NOT NULL constraint failed`（实测踩到）。字段顺序与既有行一致。
 * @returns {{state, session: object|null, completed: boolean}}
 */
function finish(state, opts = {}, nowMs = Date.now()) {
  const actual = state.startedAt ? Math.max(0, nowMs - state.startedAt) : state.durationMs;
  const isoNow = new Date(nowMs).toISOString();
  const session = {
    id: state.sessionId || `sess-${nowMs.toString(36)}`,
    task_id: state.taskId || null,
    phase: state.phase,
    started_at: new Date(state.startedAt || nowMs).toISOString(),
    ended_at: isoNow,
    duration_ms: state.durationMs,
    actual_duration_ms: actual,
    completed: 1,
    completion_reason: 'completed',
    // 既有行里 created_at ≈ startedAt、updated_at ≈ endedAt，照此对齐
    created_at: new Date(state.startedAt || nowMs).toISOString(),
    updated_at: isoNow,
  };
  const s = { ...state, updatedAt: nowMs };
  if (state.phase === PHASES.focus) {
    s.focusCount = (state.focusCount || 0) + 1;
    if (!state.taskId) s.unboundFocusCount = (state.unboundFocusCount || 0) + 1;
    s.lastFocusTaskId = state.taskId || s.lastFocusTaskId || null;
    // 到几个番茄长休息
    const every = Number(opts.longBreakEvery) || 4;
    s.phase = (s.focusCount % every === 0) ? PHASES.longBreak : PHASES.shortBreak;
  } else {
    s.phase = PHASES.focus;
  }
  const dur = durationFor(s.phase, opts);
  s.status = 'idle';
  s.durationMs = dur;
  s.remainingMs = dur;
  s.startedAt = null;
  s.targetEndAt = null;
  s.sessionId = null;
  return { state: s, session, completed: true, nextPhase: s.phase };
}

/** 写入 timer_sessions 用的 SQL（列名与真库一致，**含两个 NOT NULL 的 created_at/updated_at**）。 */
const INSERT_SESSION_SQL = `
  INSERT INTO timer_sessions
    (id, task_id, phase, started_at, ended_at, duration_ms, actual_duration_ms,
     completed, completion_reason, created_at, updated_at)
  VALUES (@id, @task_id, @phase, @started_at, @ended_at, @duration_ms, @actual_duration_ms,
     @completed, @completion_reason, @created_at, @updated_at)`;

/** 写入 timer_runtime 用的 SQL（slot='main' 一行，state_json 存整个状态）。 */
const UPSERT_RUNTIME_SQL = `
  INSERT INTO timer_runtime (slot, state_json, updated_at)
  VALUES ('main', @state_json, @updated_at)
  ON CONFLICT(slot) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`;

module.exports = {
  PHASES, newState, durationFor, remainingMs, start, pause, skip, reset, finish,
  INSERT_SESSION_SQL, UPSERT_RUNTIME_SQL,
};

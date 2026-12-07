'use strict';
/* 番茄钟计时引擎自检：单测 + **副本库真落库**
   跑法：node scripts\timer-selfcheck.js
   ── 逻辑：状态机 + 时间戳计时 + 长休息节奏
   ── 落库：把结算出的 timer_sessions / timer_runtime 真写进**副本**库，再读回核对
   真库只读（ReminderStore 的硬闸门同样适用于这里：真库默认拒绝可写连接）。 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const T = require('../timer-engine');
const { REAL_DB } = require('../reminder-store');

const COPY = path.join('D:\\WhaleGirl.Web', '_probe-write', 'state', 'runtime-timer.sqlite');
const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'timer-selfcheck.json');
const CASES = [];
const C = (name, fn) => CASES.push({ name, fn });
const OPTS = { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakEvery: 4 };
const t = (n) => 1_800_000_000_000 + n * 1000;   // 固定基准时刻

// ---------------- 逻辑 ----------------
C('初始状态与真库 state_json 同形', () => {
  const s = T.newState(OPTS);
  const keys = Object.keys(s).sort();
  return {
    expect: ['durationMs', 'focusCount', 'lastFocusTaskId', 'phase', 'remainingMs', 'sessionId', 'startedAt', 'status', 'targetEndAt', 'taskId', 'unboundFocusCount', 'updatedAt'],
    got: keys,
  };
});
C('开始 → running，targetEndAt = now + 25min', () => {
  const { state, startedSession } = T.start(T.newState(OPTS), { ...OPTS, nowMs: t(0) });
  return { expect: { status: 'running', dur: 1500000, target: t(0) + 1500000, startedSession: true }, got: { status: state.status, dur: state.durationMs, target: state.targetEndAt, startedSession } };
});
C('时间戳计时：过 10 分钟 → 剩 15 分钟（不靠累减）', () => {
  const { state } = T.start(T.newState(OPTS), { ...OPTS, nowMs: t(0) });
  return { expect: 900000, got: T.remainingMs(state, t(600)) };
});
C('暂停冻结剩余 → 暂停 5 分钟后仍是 15 分钟', () => {
  const a = T.start(T.newState(OPTS), { ...OPTS, nowMs: t(0) });
  const b = T.pause(a.state, t(600));
  return { expect: { left: 900000, status: 'paused' }, got: { left: T.remainingMs(b.state, t(900)), status: b.state.status } };
});
C('继续：从剩余时间接着走，不是从头', () => {
  const a = T.start(T.newState(OPTS), { ...OPTS, nowMs: t(0) });
  const b = T.pause(a.state, t(600));
  const c = T.start(b.state, { ...OPTS, nowMs: t(900) });
  return { expect: { status: 'running', target: t(900) + 900000, startedSession: false }, got: { status: c.state.status, target: c.state.targetEndAt, startedSession: c.startedSession } };
});
C('focus 结算 → session 记录正确 + 进入 shortBreak', () => {
  const a = T.start(T.newState(OPTS), { ...OPTS, taskId: 'task-x', nowMs: t(0) });
  const f = T.finish(a.state, OPTS, t(1500));
  return {
    expect: { phase: 'shortBreak', completed: 1, actual: 1500000, task: 'task-x', focusCount: 1 },
    got: { phase: f.state.phase, completed: f.session.completed, actual: f.session.actual_duration_ms, task: f.session.task_id, focusCount: f.state.focusCount },
  };
});
C('未绑定任务 → unboundFocusCount +1', () => {
  const a = T.start(T.newState(OPTS), { ...OPTS, taskId: null, nowMs: t(0) });
  const f = T.finish(a.state, OPTS, t(1500));
  return { expect: { unbound: 1, focusCount: 1 }, got: { unbound: f.state.unboundFocusCount, focusCount: f.state.focusCount } };
});
C('第 4 个 focus 后进 longBreak（节奏 4）', () => {
  let s = T.newState(OPTS);
  const phases = [];
  for (let i = 0; i < 4; i += 1) {
    const a = T.start(s, { ...OPTS, nowMs: t(i * 3000) });
    const f = T.finish(a.state, OPTS, t(i * 3000 + 1500));
    s = f.state;
    phases.push(s.phase);
    if (i < 3) { const b = T.start(s, { ...OPTS, nowMs: t(i * 3000 + 1600) }); const g = T.finish(b.state, OPTS, t(i * 3000 + 1900)); s = g.state; }
  }
  return { expect: { p1: 'shortBreak', p2: 'shortBreak', p3: 'shortBreak', p4: 'longBreak' }, got: { p1: phases[0], p2: phases[1], p3: phases[2], p4: phases[3] } };
});
C('短休息结算 → 回到 focus', () => {
  const a = T.start({ ...T.newState(OPTS), phase: 'shortBreak' }, { ...OPTS, nowMs: t(0) });
  const f = T.finish(a.state, OPTS, t(300));
  return { expect: 'focus', got: f.state.phase };
});
C('跳过：回到 idle 且不计完成', () => {
  const a = T.start(T.newState(OPTS), { ...OPTS, nowMs: t(0) });
  const s = T.skip(a.state, t(60));
  return { expect: { status: 'idle', remaining: 1500000 }, got: { status: s.state.status, remaining: s.state.remainingMs } };
});

// ---------------- 落库（副本）----------------
let dbResult = null;
try {
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  for (const suf of ['', '-wal', '-shm']) { try { fs.rmSync(COPY + suf, { force: true }); } catch { /* */ } }
  fs.copyFileSync(REAL_DB, COPY);

  const db = new DatabaseSync(COPY);
  try { db.exec('PRAGMA busy_timeout = 4000'); } catch { /* */ }
  const before = {
    sessions: db.prepare('SELECT COUNT(*) c FROM timer_sessions').get().c,
    runtime: db.prepare('SELECT COUNT(*) c FROM timer_runtime').get().c,
  };

  // 跑一轮 focus 并落库
  const a = T.start(T.newState(OPTS), { ...OPTS, taskId: null, nowMs: t(0) });
  const f = T.finish(a.state, OPTS, t(1500));
  db.prepare(T.INSERT_SESSION_SQL).run(f.session);
  db.prepare(T.UPSERT_RUNTIME_SQL).run({ state_json: JSON.stringify(f.state), updated_at: new Date(t(1500)).toISOString() });

  const after = {
    sessions: db.prepare('SELECT COUNT(*) c FROM timer_sessions').get().c,
    runtime: db.prepare('SELECT COUNT(*) c FROM timer_runtime').get().c,
  };
  const back = db.prepare('SELECT * FROM timer_sessions WHERE id = ?').get(f.session.id);
  const rt = db.prepare("SELECT * FROM timer_runtime WHERE slot='main'").get();
  const parsed = JSON.parse(rt.state_json);

  // 统计口径要把这条算进去：focus + completed=1
  const counted = db.prepare("SELECT COUNT(*) c FROM timer_sessions WHERE phase='focus' AND completed=1").get().c;
  db.close();

  dbResult = {
    copy: COPY,
    sessionsBefore: before.sessions, sessionsAfter: after.sessions,
    runtimeBefore: before.runtime, runtimeAfter: after.runtime,
    rowBack: back,
    runtimeStateJson: rt.state_json.slice(0, 160),
    runtimePhase: parsed.phase, runtimeFocusCount: parsed.focusCount,
    focusCompletedCount: counted,
  };
  C('落库：timer_sessions +1 且字段读回一致', () => ({
    expect: { sessions: before.sessions + 1, completed: 1, phase: 'focus', actual: 1500000 },
    got: { sessions: after.sessions, completed: back.completed, phase: back.phase, actual: back.actual_duration_ms },
  }));
  C('落库：timer_runtime 仍 1 行（upsert 不新增）且 state_json 可解析', () => ({
    expect: { runtime: before.runtime, phase: 'shortBreak', focusCount: 1 },
    got: { runtime: after.runtime, phase: parsed.phase, focusCount: parsed.focusCount },
  }));
  C('落库：新会话被统计口径计入（focus+completed=1）', () => ({
    expect: true,
    got: counted >= 1,
  }));
} catch (e) {
  C('落库（副本）', () => ({ expect: 'ok', got: 'EX: ' + e.message }));
  dbResult = { error: e.message };
}

// ---------------- 跑 ----------------
const w = (s, n) => String(s).padEnd(n);
let pass = 0; const rows = [];
for (const c of CASES) {
  let got, err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ name: c.name, ok, got });
}
const lines = [];
lines.push('=== 阶段 5d 番茄钟计时引擎自检 ===');
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${JSON.stringify(r.got)}`);
lines.push('');
lines.push('落库读数：' + JSON.stringify(dbResult));
lines.push('');
lines.push(`合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, dbResult, pass, total: CASES.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === CASES.length ? 0 : 1;

'use strict';
/* 阶段 5d · 番茄钟落库自检（副本库；真库只读反例）
   跑法：node scripts\timer-db-selfcheck.js
   用**可注入时钟**把 25 分钟快进掉，验证：
     · 推进过程中 timer_runtime 恒 1 行、state_json 里的 remainingMs 随时间戳递减
     · 到点写出一条 timer_sessions（字段与口径对齐）
     · 真库侧：只读连接 → 计时照跑但**不落库**，且真库 SHA/mtime 不变 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { TimerStore, TimerDriver, REAL_DB } = require('../timer-store');

const COPY = path.join('D:\\WhaleGirl.Web', '_probe-write', 'state', 'runtime-pomo.sqlite');
const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'timer-db-selfcheck.json');
const OPTS = { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakEvery: 4 };
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();
const st = (p) => { const s = fs.statSync(p); return { sha256: sha(p), mtime: s.mtime.toISOString() }; };

const R = { cases: [], real: {}, copy: {}, ok: null };
const C = (n, pass, detail) => R.cases.push({ name: n, pass, detail });

// 可注入时钟
let NOW = 1_800_000_000_000;
const nowFn = () => NOW;

// ============ 副本：完整走一轮 focus ============
fs.mkdirSync(path.dirname(COPY), { recursive: true });
for (const s of ['', '-wal', '-shm']) { try { fs.rmSync(COPY + s, { force: true }); } catch { /* */ } }
fs.copyFileSync(REAL_DB, COPY);

const logs = [];
const store = new TimerStore(COPY, { onLog: (m) => logs.push(m) });
const drv = new TimerDriver(store, { opts: OPTS, now: nowFn, tickMs: 999999 });   // 不自动跳，手动 tick

const before = store.counts();
const s0 = drv.start(null);                                        // 未绑定任务
C('start 后 status=running、durationMs=25min、timer_runtime 仍 1 行',
  s0.status === 'running' && s0.durationMs === 1500000 && store.counts().runtime === before.runtime,
  { status: s0.status, durationMs: s0.durationMs, runtime: store.counts().runtime });

NOW += 10 * 60 * 1000;                                             // 快进 10 分钟
let t = drv.tick();
const midJson = JSON.parse(store.db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get().state_json);
C('推进 10 分钟：remainingMs 由时间戳算出 = 15 分钟（不是累减）',
  t.completed === false && midJson.remainingMs === 900000 && midJson.status === 'running',
  { remainingMs: midJson.remainingMs, status: midJson.status, completed: t.completed });

NOW += 15 * 60 * 1000;                                             // 再快进 15 分钟 → 到点
t = drv.tick();
const after = store.counts();
C('到点：completed=true，并写出 1 条 timer_sessions',
  t.completed === true && after.sessions === before.sessions + 1,
  { completed: t.completed, sessionsBefore: before.sessions, sessionsAfter: after.sessions });

const row = store.db.prepare('SELECT * FROM timer_sessions WHERE id = ?').get(t.session.id);
C('session 字段对齐：phase=focus、completed=1、actual=1500000、UTC Z 结尾时间戳',
  row && row.phase === 'focus' && row.completed === 1 && row.actual_duration_ms === 1500000
    && /Z$/.test(row.started_at) && /Z$/.test(row.ended_at) && /Z$/.test(row.created_at) && /Z$/.test(row.updated_at),
  row);

const rt = store.db.prepare("SELECT * FROM timer_runtime WHERE slot='main'").get();
const rtState = JSON.parse(rt.state_json);
C('timer_runtime 仍恒 1 行；到点后自动切到 shortBreak / idle',
  after.runtime === 1 && rtState.status === 'idle' && rtState.phase === 'shortBreak' && rtState.focusCount === 1,
  { runtime: after.runtime, status: rtState.status, phase: rtState.phase, focusCount: rtState.focusCount });

const counted = store.db.prepare("SELECT COUNT(*) c FROM timer_sessions WHERE phase='focus' AND completed=1").get().c;
C('新 session 被统计口径计入（focus + completed=1）', counted === 12, { counted });

// 重启续跑：新 driver 从库里读回状态
const drv2 = new TimerDriver(store, { opts: OPTS, now: nowFn, tickMs: 999999 });
C('重启续跑：新 driver 从 timer_runtime 读回状态（phase=shortBreak）',
  drv2.state.phase === 'shortBreak', { phase: drv2.state.phase, status: drv2.state.status });

driver0: { store.close(); }
R.copy = { path: COPY, before, after, row, rtState, logs, remainingMidMs: midJson.remainingMs };

// ============ 真库：只读反例 ============
const realBefore = st(REAL_DB);
const rlogs = [];
const rstore = new TimerStore(REAL_DB, { onLog: (m) => rlogs.push(m) });
const rdrv = new TimerDriver(rstore, { opts: OPTS, now: nowFn, tickMs: 999999 });
const rstart = rdrv.start(null);
const rsaved = rstore.saveRuntime({ test: 1 });
const rsession = rstore.saveSession({ id: 'x', task_id: null, phase: 'focus', started_at: new Date().toISOString(), ended_at: new Date().toISOString(), duration_ms: 1, actual_duration_ms: 1, completed: 1, completion_reason: 'test', created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
rstore.close();
const realAfter = st(REAL_DB);

C('真库反例：只读连接 → writable=false、写 runtime/session 均返回 false',
  rstore.writable === false && rsaved === false && rsession === false,
  { writable: rstore.writable, saveRuntime: rsaved, saveSession: rsession, logs: rlogs });
C('真库反例：计时仍能算（status=running），但 SHA256/mtime 未变',
  rstart.status === 'running' && realAfter.sha256 === realBefore.sha256 && realAfter.mtime === realBefore.mtime,
  { status: rstart.status, shaBefore: realBefore.sha256, shaAfter: realAfter.sha256, mtimeUnchanged: realAfter.mtime === realBefore.mtime });
R.real = { before: realBefore, after: realAfter, logs: rlogs, wrote: { saveRuntime: rsaved, saveSession: rsession } };

R.ok = R.cases.every((c) => c.pass);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(R, null, 2), 'utf8');
const lines = [];
lines.push('=== 阶段 5d 番茄钟落库自检 ===');
for (const c of R.cases) lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.detail)}`);
lines.push('');
lines.push(`合计 ${R.cases.length} 条，通过 ${R.cases.filter((c) => c.pass).length}，失败 ${R.cases.filter((c) => !c.pass).length}`);
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = R.ok ? 0 : 1;

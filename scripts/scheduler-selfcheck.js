'use strict';
/* 提醒调度单测：逐条用例表（输入 → 期望 → 实得）。
   跑法：node scripts\scheduler-selfcheck.js
   纯逻辑，不需要 Electron，也不碰任何库。 */

const { ReminderScheduler, createScheduleState } = require('../reminder-schedule');

// 10 条真提醒（照抄真库），enabled 全 1
const REM = [
  { id: 'r1', time: '12:00', label: '中午汇报', enabled: 1 },
  { id: 'r2', time: '18:00', label: '傍晚汇报', enabled: 1 },
  { id: 'r3', time: '19:00', label: '晚间汇报', enabled: 1 },
  { id: 'r4', time: '20:00', label: '晚间汇报', enabled: 1 },
  { id: 'r5', time: '21:00', label: '晚间汇报', enabled: 1 },
  { id: 'r6', time: '22:00', label: '晚间汇报', enabled: 1 },
  { id: 'r7', time: '22:30', label: '睡前汇报', enabled: 1 },
  { id: 'r8', time: '23:00', label: '睡前汇报', enabled: 1 },
  { id: 'r9', time: '23:30', label: '睡前汇报', enabled: 1 },
  { id: 'r10', time: '23:50', label: '睡觉提醒', enabled: 1 },
];

const at = (h, m, s = 0) => new Date(2026, 9, 9, h, m, s); // 2026-10-09 本地
const CASES = [];
const T = (name, fn) => CASES.push({ name, fn });

// ---- 基本触发 ----
T('12:00:05 到点 → 应触发 r1', () => {
  const s = new ReminderScheduler(REM);
  const r = s.shouldFire(at(12, 0, 5));
  return { expect: { fire: true, reason: 'due', id: 'r1' }, got: { fire: r.fire, reason: r.reason, id: r.reminder && r.reminder.id } };
});

T('12:00 同一分钟内第二次 → 不重复触发', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 1));
  const b = s.shouldFire(at(12, 0, 40));
  return { expect: { first: true, second: false }, got: { first: a.fire, second: b.fire } };
});

T('12:01 新的一分钟但已过点 → 默认容差不触发', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 1));
  const b = s.shouldFire(at(12, 1, 1));
  return { expect: { first: true, second: false }, got: { first: a.fire, second: b.fire } };
});

T('容差 2 分：12:01 仍在窗口内 → 触发一次（且只一次）', () => {
  const s = new ReminderScheduler(REM, { toleranceMinutes: 2 });
  const a = s.shouldFire(at(12, 1, 1));
  const b = s.shouldFire(at(12, 1, 30));   // 同一分钟再来
  return { expect: { first: true, second: false }, got: { first: a.fire, second: b.fire } };
});

T('未到点不触发（11:59）', () => {
  const s = new ReminderScheduler(REM);
  const r = s.shouldFire(at(11, 59, 30));
  return { expect: { fire: false }, got: { fire: r.fire } };
});

T('已停用的提醒不触发（r1 enabled=0）', () => {
  const rem = REM.map((r) => (r.id === 'r1' ? { ...r, enabled: 0 } : r));
  const s = new ReminderScheduler(rem);
  const r = s.shouldFire(at(12, 0, 5));
  return { expect: { fire: false }, got: { fire: r.fire } };
});

T('时间串非法 → 跳过，不抛异常', () => {
  const s = new ReminderScheduler([{ id: 'x', time: '25:99', enabled: 1 }, ...REM]);
  const r = s.shouldFire(at(12, 0, 5));
  return { expect: { fire: true, id: 'r1' }, got: { fire: r.fire, id: r.reminder && r.reminder.id } };
});

// ---- 多条同时到点：取最晚的一条 ----
T('容差 10 分内的 12:00 与 ... 只有 12:00 → 取 r1', () => {
  const s = new ReminderScheduler(REM, { toleranceMinutes: 10 });
  const r = s.shouldFire(at(12, 5, 0));
  return { expect: { fire: true, id: 'r1' }, got: { fire: r.fire, id: r.reminder && r.reminder.id } };
});

T('跨天重置：次日 12:00 仍能触发（前一日的去重不残留）', () => {
  const s = new ReminderScheduler(REM);
  const d1 = s.shouldFire(new Date(2026, 9, 9, 12, 0, 5));
  const d2 = s.shouldFire(new Date(2026, 9, 10, 12, 0, 5));
  return { expect: { d1: true, d2: true }, got: { d1: d1.fire, d2: d2.fire } };
});

// ---- snooze ----
T('snooze：12:00 触发 → 「稍后 5 分」→ 12:05 再触发（reason=snooze）', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 5));
  s.resolve('later', a, at(12, 0, 5), 5);
  const b = s.shouldFire(at(12, 5, 10));
  return {
    expect: { first: true, second: true, reason: 'snooze' },
    got: { first: a.fire, second: b.fire, reason: b.reason },
  };
});

T('snooze 弹过之后自动清除 → 12:06 不再弹', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 5));
  s.resolve('later', a, at(12, 0, 5), 5);
  s.shouldFire(at(12, 5, 10));
  const c = s.shouldFire(at(12, 6, 10));
  return { expect: { third: false }, got: { third: c.fire } };
});

T('snooze 到点那一分钟内不重复弹', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 5));
  s.resolve('later', a, at(12, 0, 5), 5);
  const b1 = s.shouldFire(at(12, 5, 10));
  const b2 = s.shouldFire(at(12, 5, 50));
  return { expect: { b1: true, b2: false }, got: { b1: b1.fire, b2: b2.fire } };
});

T('confirmed → 清除 snooze，且不与正常到点互相干扰', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 5));
  s.resolve('later', a, at(12, 0, 5), 5);
  s.resolve('confirmed', a, at(12, 1, 0));
  const snap = s.snapshot();
  return { expect: { snoozeUntil: null }, got: { snoozeUntil: snap.snoozeUntil } };
});

T('未到 snooze 时间 → 不触发', () => {
  const s = new ReminderScheduler(REM);
  const a = s.shouldFire(at(12, 0, 5));
  s.resolve('later', a, at(12, 0, 5), 5);
  const b = s.shouldFire(at(12, 3, 0));
  return { expect: { fire: false }, got: { fire: b.fire } };
});

// ---- 真库 10 条全跑一遍，确认没有一条被漏 ----
T('真库 10 条提醒逐条到点都能触发', () => {
  const s = new ReminderScheduler(REM, { toleranceMinutes: 0 });
  const miss = [];
  for (const r of REM) {
    const [h, m] = r.time.split(':').map(Number);
    const res = s.shouldFire(new Date(2026, 9, 9, h, m, 3));
    if (!res.fire || (res.reminder && res.reminder.id) !== r.id) miss.push(`${r.time}#${r.id}`);
  }
  return { expect: { missing: [] }, got: { missing: miss } };
});

// ---- 回归：容差跨分钟边界不得重复弹（隐藏常驻探针实测踩到的坑）----
T('【回归】容差1分：12:00 到点后，12:01 不得再弹同一条', () => {
  const s = new ReminderScheduler(REM, { toleranceMinutes: 1 });
  const a = s.shouldFire(at(12, 0, 6));
  const b = s.shouldFire(at(12, 0, 26));
  const c = s.shouldFire(at(12, 0, 46));
  const d = s.shouldFire(at(12, 1, 6));   // ← 旧实现这里会再弹一次
  return {
    expect: { a: true, b: false, c: false, d: false },
    got: { a: a.fire, b: b.fire, c: c.fire, d: d.fire },
  };
});

T('【回归】两条提醒同在 12:00，各自只弹一次', () => {
  const rem = [{ id: 'x1', time: '12:00', enabled: 1 }, { id: 'x2', time: '12:00', enabled: 1 }, ...REM.filter((r) => r.time !== '12:00')];
  const s = new ReminderScheduler(rem, { toleranceMinutes: 1 });
  const f1 = s.shouldFire(at(12, 0, 6));    // 弹一条
  const f2 = s.shouldFire(at(12, 1, 6));    // 弹另一条（同分钟不同 id 允许）
  const f3 = s.shouldFire(at(12, 2, 6));    // 都弹过了
  return {
    expect: { n1: true, n2: true, n3: false },
    got: { n1: f1.fire, n2: f2.fire, n3: f3.fire },
  };
});

// ===== 跨重建去重（线上 20:00 事故的回归）=====
// 事故真实时间轴（用户从线上心跳里读出来的）：
//   [hidden] tick #42 @20:00:11 fire=due(20:00) **弹窗已建**
//   [hidden] tick #46 @20:01:31 fire=due(20:00) **弹窗已建**   ← 80 秒后又弹
// 算术：`46 % 15 === 1` → **tick#46 正是重建 tick**；且 20:01 - 20:00 = 1 分钟，
// 仍在 toleranceMinutes=1 的窗口内 → 旧实现 `new ReminderScheduler()` 把 `_fired` 清空
// → 又弹一次。
//
// ⚠️ 我自己第一版复现**没复现出来**，原因值得记下来：
//    我把 tick#1 放在 20:00:11，于是重建 tick 落在 #16/#31 → 20:05:11 / 20:10:11，
//    离容差窗口 5 分钟远，压根撞不上。也就是说——**"撞上"完全取决于 tick 相位**，
//    所以自检不能只造一条时间轴，必须造**相位撞上**的那条 + 一条相位躲开的做对照。
const REBUILD_EVERY = 15;          // 与 main.js 的 `tickNo % 15 === 1` 一致
const TICK_MS = 20 * 1000;         // 与生产 tick=20s 一致

/** 与 main.js 完全同构的重建判定（注意 n>1：第 1 跳是首次构造，不是重建） */
const isRebuildTick = (n) => n > 1 && n % REBUILD_EVERY === 1;

/**
 * 跑一条真实时间轴。
 * @param {Date} tick1At  第 1 跳的时刻（**决定相位**，也就是决定会不会撞上容差窗口）
 * @param {boolean} shareState  true=新实现（状态外部持有）；false=旧实现（重建即清空）
 */
function runTimeline(tick1At, shareState) {
  const rows = [{ id: 'x', time: '20:00', label: 'x', enabled: 1 }];
  const state = createScheduleState();
  let sched = new ReminderScheduler(rows, { toleranceMinutes: 1, state });
  const fires = [];
  for (let n = 1; n <= 70; n += 1) {
    if (isRebuildTick(n)) {
      sched = shareState
        ? sched.rebuild(rows)                                          // 新：原地换列表，状态不动
        : new ReminderScheduler(rows, { toleranceMinutes: 1 });        // 旧：重建即清空
    }
    const now = new Date(tick1At.getTime() + (n - 1) * TICK_MS);
    const r = sched.shouldFire(now);
    if (r.fire) {
      fires.push({
        tick: n,
        at: `${r.minuteKey}:${String(now.getSeconds()).padStart(2, '0')}`,
        timeKey: r.timeKey,
        reason: r.reason,
        onRebuildTick: isRebuildTick(n),
      });
    }
  }
  return fires;
}

// 相位**撞上**容差窗口的那条（对齐线上 tick#42 @20:00:11 ⇒ tick#46 @20:01:31 是重建 tick）
const PHASE_HIT = new Date(2026, 9, 10, 19, 46, 31);
// 相位**躲开**的那条（第一跳在 20:00:11，重建 tick 落在 20:05:11 之后）
const PHASE_MISS = new Date(2026, 9, 10, 20, 0, 11);

T('★旧实现复现（相位撞上）：同一条提醒弹**两次**，第二次在重建 tick 上', () => {
  const fires = runTimeline(PHASE_HIT, false);
  return {
    expect: { count: 2, firstTick: 42, firstAt: '20:00:11', secondTick: 46, secondAt: '20:01:31', secondOnRebuildTick: true },
    got: {
      count: fires.length,
      firstTick: fires[0] && fires[0].tick, firstAt: fires[0] && fires[0].at,
      secondTick: fires[1] && fires[1].tick, secondAt: fires[1] && fires[1].at,
      secondOnRebuildTick: !!(fires[1] && fires[1].onRebuildTick),
    },
  };
});

T('★修复后（同一相位）：**只弹一次**', () => {
  const fires = runTimeline(PHASE_HIT, true);
  return {
    expect: { count: 1, firstTick: 42, firstAt: '20:00:11', timeKey: '20:00' },
    got: { count: fires.length, firstTick: fires[0] && fires[0].tick, firstAt: fires[0] && fires[0].at, timeKey: fires[0] && fires[0].timeKey },
  };
});

T('★相位躲开时旧实现也只弹一次（说明"没犯"是运气，不是逻辑）', () => {
  const broken = runTimeline(PHASE_MISS, false);
  return { expect: { brokenCount: 1 }, got: { brokenCount: broken.length } };
});

T('★修复后相位躲开同样只弹一次（两种相位都覆盖）', () => {
  const fixed = runTimeline(PHASE_MISS, true);
  return { expect: { fixedCount: 1 }, got: { fixedCount: fixed.length } };
});

T('★重建**不会**弄丢 snooze（"稍后"也要活过重建）', () => {
  const T0 = new Date(2026, 9, 10, 20, 0, 0);
  const rows = [{ id: 'y', time: '20:00', label: 'y', enabled: 1 }];
  const state = createScheduleState();
  let sched = new ReminderScheduler(rows, { toleranceMinutes: 1, state });
  const r1 = sched.shouldFire(T0);                                  // 到点，弹
  sched.resolve('later', { reminder: rows[0], timeKey: '20:00', nowMinutes: 20 * 60 }, T0, 5);
  const before = JSON.stringify(sched.snapshot().snoozeUntil);
  sched = sched.rebuild(rows);                                      // ← 重建
  const after = JSON.stringify(sched.snapshot().snoozeUntil);
  const r2 = sched.shouldFire(new Date(T0.getTime() + 5 * 60000));  // 20:05 → 应因 snooze 再弹
  return {
    expect: { firstFire: true, snoozeIntact: true, secondReason: 'snooze' },
    got: { firstFire: r1.fire, snoozeIntact: before === after, secondReason: r2.reason },
  };
});

T('★去重键形态：= 日期 + T# + 提醒id，**不含当前分钟**', () => {
  const s = createScheduleState();
  const sc = new ReminderScheduler([{ id: 'abc', time: '20:00', enabled: 1 }], { toleranceMinutes: 1, state: s });
  const r = sc.shouldFire(new Date(2026, 9, 10, 20, 0, 30));
  const r2 = sc.shouldFire(new Date(2026, 9, 10, 20, 1, 10));       // 跨分钟后仍在容差内
  return {
    expect: { key: '2026-10-10T#abc', matchesShape: true, secondFire: false },
    got: { key: r.key, matchesShape: /^\d{4}-\d{2}-\d{2}T#/.test(r.key), secondFire: r2.fire },
  };
});

T('★重建计数可读（心跳能看到重建过几次）', () => {
  const s = createScheduleState();
  const sc = new ReminderScheduler([{ id: 'z', time: '20:00', enabled: 1 }], { toleranceMinutes: 1, state: s });
  sc.rebuild([{ id: 'z', time: '20:00', enabled: 1 }]);
  sc.rebuild([{ id: 'z', time: '20:00', enabled: 1 }]);
  return { expect: { rebuildCount: 2, firedStillEmpty: true }, got: { rebuildCount: sc.snapshot().rebuildCount, firedStillEmpty: sc.snapshot().firedCount === 0 } };
});

// ---- 跑 ----
let pass = 0;
const rows = [];
for (const c of CASES) {
  let got, err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ case: c.name, expect: got.expect, got: got.got, ok });
}

const w = (s, n) => String(s).padEnd(n);
process.stdout.write(w('结果', 6) + w('用例', 52) + '期望 → 实得\n');
process.stdout.write('-'.repeat(120) + '\n');
for (const r of rows) {
  process.stdout.write(
    w(r.ok ? 'PASS' : 'FAIL', 6) +
    w(r.case, 52) +
    JSON.stringify(r.expect) + ' → ' + JSON.stringify(r.got) + '\n'
  );
}
process.stdout.write(`\n合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}\n`);
process.exitCode = pass === CASES.length ? 0 : 1;

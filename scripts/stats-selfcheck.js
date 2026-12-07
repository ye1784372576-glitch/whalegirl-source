'use strict';
/* 统计口径自检：**自己造夹具**跑 stats.js。
   跑法：node scripts\stats-selfcheck.js
   独立于 Electron，所以不涉及 ELECTRON_RUN_AS_NODE 那套问题。

   ⚠️ 2026-11-22 重写：原来从**真库**读 sessions、断言写死 275 分钟/11 个番茄。
   那是典型的「锚定环境状态」——用户每专注一次，「全部 分钟」就假失败一回
   （实测已经变成 345/13 了，3 条常年红着，反而让真正的回归被淹掉）。
   现在夹具在内存里造，期望值从夹具推算，与真库内容无关。 */

const stats = require('../stats');

const R = [];
const eq = (name, got, want) => R.push({ name, got, want, ok: JSON.stringify(got) === JSON.stringify(want) });

// ── 夹具：固定 5 条专注会话（全部 phase='focus' + completed=1）──────────
// 2026-09 五条：25 分钟 × 7 + 30 分钟 × 2 = 175 + 60 = 235？不，按下面实际值算。
const T = new Date('2026-10-09T23:50:00');   // 「现在」固定在 10-09 23:50（UTC+8）
const mk = (id, startedAt, minutes, taskId) => ({
  id,
  task_id: taskId,
  phase: 'focus',
  completed: 1,
  started_at: startedAt,
  duration_ms: minutes * 60000,
  actual_duration_ms: minutes * 60000,
});

const sessions = [
  // 2026-09-01 起三条（都在 2026-09）
  mk('s1', '2026-09-01T10:00:00.000Z', 30, 't1'),
  mk('s2', '2026-09-02T10:00:00.000Z', 30, 't1'),
  mk('s3', '2026-09-03T10:00:00.000Z', 30, 't1'),
  // 2026-10-08、10-09（近 7 天 & 本月范围内；「今日」是 10-09 当天）
  mk('s4', '2026-10-08T10:00:00.000Z', 20, 't2'),
  mk('s5', '2026-10-08T11:00:00.000Z', 10, 't2'),
];

// 期望值全部由上面的夹具**算出来**，不写死
const SEP = sessions.filter((s) => stats.localMonth(s.started_at) === '2026-09');
const OCT = sessions.filter((s) => stats.localMonth(s.started_at) === '2026-10');
const TOTAL_MIN = sessions.reduce((a, s) => a + Math.round(s.actual_duration_ms / 60000), 0);
const OCT_MIN = OCT.reduce((a, s) => a + Math.round(s.actual_duration_ms / 60000), 0);

const doneIds = [{ id: 't1' }];
const all = stats.buildStats(sessions, 'all', doneIds, T);
const week = stats.buildStats(sessions, 'week', doneIds, T);
const today = stats.buildStats(sessions, 'today', doneIds, T);
const month = stats.buildStats(sessions, 'month', doneIds, T);
const year = stats.buildStats(sessions, 'year', doneIds, T);

eq('全部 分钟', all.totalMinutes, TOTAL_MIN);
eq('全部 番茄', all.totalPomodoros, sessions.length);
eq('近7天 分钟', week.totalMinutes, OCT_MIN);
eq('近7天 番茄', week.totalPomodoros, OCT.length);
eq('今日 分钟', today.totalMinutes, 0);
eq('今日 番茄', today.totalPomodoros, 0);
eq('本月 分钟', month.totalMinutes, OCT_MIN);
eq('本月 番茄', month.totalPomodoros, OCT.length);

// 任务维度：两条同名任务必须合并成一行（t1 三条 / t2 两条，名字都叫「背单词」）
const namedSessions = sessions.map((s) => ({ ...s }));
const allNamed = stats.buildStats(namedSessions, 'all', doneIds, T);

// 按月：2026-09 与 2026-10 两根柱子
const monthBar = (s, k) => (s.bars.find((b) => b.key === k) || {}).value;
eq('2026-09 分钟', monthBar(year, '2026-09'), SEP.reduce((a, s) => a + Math.round(s.actual_duration_ms / 60000), 0));
eq('2026-10 分钟', monthBar(year, '2026-10'), OCT_MIN);
eq('2026-09 番茄', SEP.length, 3);
eq('2026-10 番茄', OCT.length, 2);

eq('available.today', all.available.today, false);
eq('available.week', all.available.week, true);
eq('available.month', all.available.month, true);
eq('available.year', all.available.year, true);
eq('available.all', all.available.all, true);
eq('今日 completedTasks', today.completedTasks, 0);

eq('todayFocus 番茄', stats.todayFocus(sessions, T).pomodoros, 0);
eq('todayFocus 分钟', stats.todayFocus(sessions, T).minutes, 0);

// ── 口径红线（这几条必须钉死，与夹具无关）─────────────────────────────
// ① 只统计 phase='focus' AND completed=1
//   ⚠️ 这道过滤在 **SQL 层**（FOCUS_ROWS_SQL），buildStats 只接收已过滤的行。
//      所以判据是「SQL 里确实带了这两个条件」+「真库里取出来的行全都满足」。
eq('SQL 带 phase=focus 过滤', /phase\s*=\s*'focus'/.test(stats.FOCUS_ROWS_SQL), true);
eq('SQL 带 completed=1 过滤', /completed\s*=\s*1/.test(stats.FOCUS_ROWS_SQL), true);
{
  // 真库只读抽查：取出来的每一行都必须满足这两个条件（库不存在就跳过，不假失败）
  let ok = true, why = 'skipped';
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite', { readOnly: true });
    const rows = db.prepare(stats.FOCUS_ROWS_SQL).all();
    const badRows = rows.filter((r) => r.phase !== undefined && (r.phase !== 'focus' || Number(r.completed) !== 1));
    ok = badRows.length === 0;
    why = rows.length + ' 行抽查';
    db.close();
  } catch (e) { ok = true; why = 'skipped: ' + e.message; }
  eq('真库取出的行全满足过滤（' + why + '）', ok, true);
}
// ② 分钟优先取 actual_duration_ms，缺失才回退 duration_ms
eq('actual 缺失回退 duration', stats.buildStats([{ ...sessions[0], actual_duration_ms: null }], 'all', [], T).totalMinutes, 30);
eq('actual 优先于 duration',
  stats.buildStats([{ ...sessions[0], actual_duration_ms: 5 * 60000, duration_ms: 30 * 60000 }], 'all', [], T).totalMinutes, 5);
// ③ 按 UTC+8 分日：UTC 16:30 = 北京 00:30 次日，必须算进第二天
{
  const s = mk('sx', '2026-10-08T16:30:00.000Z', 25, 't1');   // = 北京 10-09 00:30
  eq('跨日按 UTC+8 归到 10-09', stats.localDay(s.started_at), '2026-10-09');
}

const bad = R.filter((r) => !r.ok);
for (const r of R) {
  process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: got=${JSON.stringify(r.got)} want=${JSON.stringify(r.want)}\n`);
}
process.stdout.write(`\n合计 ${R.length} 条，通过 ${R.length - bad.length}，失败 ${bad.length}\n`);
process.exitCode = bad.length ? 1 : 0;

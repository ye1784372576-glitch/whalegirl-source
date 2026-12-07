'use strict';
/* ① 今日汇报自检
   跑法：node scripts\daily-report-selfcheck.js

   核心要证的两件事：
     1. **口径与统计页是同一套**（不出现第二套）：逐项拿 stats.js 的原始输出对比，
        包括"actual_duration_ms 缺失回退 duration_ms"这条；
     2. **今天没数据不许编**：必须是那句如实话，且**不能**出现"0 分钟"被当成成绩。
   写库一律不涉及（本模块是纯函数）。 */

const fs = require('node:fs');
const path = require('node:path');
const { buildDailyReport, todaySummary } = require('../daily-report');
const stats = require('../stats');

const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'daily-report-selfcheck.json');
const cases = [];
const C = (name, fn) => cases.push({ name, fn });

const D = (y, m, d, hh = 12) => new Date(y, m - 1, d, hh, 0, 0);
const iso = (y, m, d, hh, mm = 0) => new Date(y, m - 1, d, hh, mm, 0).toISOString();

// 造会话：形状与 stats.FOCUS_ROWS_SQL 的输出一致
const sess = (task, startedAt, ms, actual) => ({
  id: 's-' + Math.random().toString(16).slice(2, 8),
  task_id: task,
  started_at: startedAt,
  duration_ms: ms,
  actual_duration_ms: actual === undefined ? null : actual,
  task_title: task,
});

C('无数据 → 如实说「今天还没有专注记录」，且不得出现伪造数字', () => {
  const r = buildDailyReport([], { now: D(2026, 10, 10) });
  return {
    expect: { mode: 'report-empty', hasNoRecord: true, hasData: false, noMinutesDigits: true },
    got: {
      mode: r.mode,
      hasNoRecord: /今天还没有专注记录/.test(r.text),
      hasData: r.summary.hasData,
      // 不许出现"专注了 N 分钟 / N 个番茄"这种编出来的成绩
      noMinutesDigits: !/\d+\s*分钟|\d+\s*个番茄/.test(r.text),
    },
  };
});

C('单任务：主句含分钟与番茄数，且**不**重复列任务明细', () => {
  const S = [sess('背单词', iso(2026, 10, 10, 9), 1500000, 1500000),
    sess('背单词', iso(2026, 10, 10, 10), 1500000, 1500000)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  return {
    expect: { mode: 'report', hasMain: true, minutes: 50, pomodoros: 2, noDetailLine: true },
    got: {
      mode: r.mode,
      hasMain: /背单词专注了 50 分钟，2 个番茄。/.test(r.text),
      minutes: r.summary.minutes,
      pomodoros: r.summary.pomodoros,
      noDetailLine: !/明细：/.test(r.text),
    },
  };
});

C('多任务：写出「明细」一行，且按任务名聚合（同名合并）', () => {
  const S = [sess('背单词', iso(2026, 10, 10, 9), 1500000, 1500000),
    sess('背单词', iso(2026, 10, 10, 10), 1500000, 1500000),
    sess('数学', iso(2026, 10, 10, 11), 1800000, 1800000)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  // 任务维度按**分钟降序**（与统计页 taskSlices 同一排序）：背单词 50 > 数学 30
  return {
    expect: { mode: 'report', hasDetail: true, tasks: 2, minutes: 80, first: '背单词', second: '数学' },
    got: {
      mode: r.mode,
      hasDetail: /明细：/.test(r.text),
      tasks: r.summary.tasks.length,
      minutes: r.summary.minutes,
      first: r.summary.tasks[0].name,
      second: r.summary.tasks[1].name,
    },
  };
});

C('★口径一致性：逐项与 stats.js 同源（含 actual 缺失回退 duration）', () => {
  const S = [
    sess('背单词', iso(2026, 10, 10, 9), 1500000, 1500000),   // actual 有
    sess('背单词', iso(2026, 10, 10, 10), 1500000, null),     // actual 缺失 → 回退 duration
    sess('数学', iso(2026, 10, 10, 11), 600000, 900000),      // actual 与 duration 不同 → 取 actual
    sess('数学', iso(2026, 10, 9, 23), 1500000, 1500000),     // **昨天** → 不该进今日
  ];
  const now = D(2026, 10, 10);
  const mine = todaySummary(S, now);
  const viaStats = stats.todayFocus(S, now);                 // 统计页 KPI 用的同一个函数
  const bs = stats.buildStats(S, 'today', [], now);          // 统计页任务维度用的同一个函数
  const totalMinutesViaStats = (bs.taskSlices || []).reduce((a, t) => a + t.minutes, 0);
  const totalPomoViaStats = (bs.taskSlices || []).reduce((a, t) => a + t.pomodoros, 0);
  return {
    expect: {
      minutesEq: true, pomodorosEq: true, taskMinutesEq: true, taskPomoEq: true,
      minutes: 65, pomodoros: 3,
    },
    got: {
      minutesEq: mine.minutes === viaStats.minutes,
      pomodorosEq: mine.pomodoros === viaStats.pomodoros,
      taskMinutesEq: mine.minutes === totalMinutesViaStats,
      taskPomoEq: mine.pomodoros === totalPomoViaStats,
      minutes: mine.minutes,
      pomodoros: mine.pomodoros,
    },
  };
});

C('★actual_duration_ms 缺失时用 duration_ms（15 分钟那条）', () => {
  const S = [sess('背单词', iso(2026, 10, 10, 10), 900000, null)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  return { expect: { minutes: 15 }, got: { minutes: r.summary.minutes } };
});

C('★actual_duration_ms 存在时**优先**用它（哪怕和 duration 不同）', () => {
  const S = [sess('数学', iso(2026, 10, 10, 11), 600000, 900000)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  return { expect: { minutes: 15 }, got: { minutes: r.summary.minutes } };
});

C('★昨天有数据、今天没有 → 仍是「今天还没有专注记录」（不许把昨天的算进今天）', () => {
  const S = [sess('背单词', iso(2026, 10, 9, 20), 1500000, 1500000)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  return {
    expect: { mode: 'report-empty', hasData: false },
    got: { mode: r.mode, hasData: r.summary.hasData },
  };
});

C('★语气要求：短、口语、可直接粘（不出现机器腔、不长篇）', () => {
  const S = [sess('背单词', iso(2026, 10, 10, 9), 3000000, 3000000)];
  const r = buildDailyReport(S, { now: D(2026, 10, 10) });
  const lines = r.text.split(/\r?\n/).filter(Boolean);
  const maxLen = Math.max(...lines.map((l) => l.length));
  return {
    expect: { lines: 2, shortEnough: true, noMachineTone: true },
    got: {
      lines: lines.length,
      shortEnough: maxLen <= 40,          // 只断言"够短"，不要把具体长度当期望值（那是自相矛盾的写法）
      noMachineTone: !/根据统计|数据分析|综上|如下所示/.test(r.text),
    },
  };
});

C('空白模板仍可用（次入口），形状与原来一致', () => {
  const { defaultClipboardTemplate } = require('../popup-core');
  const t = defaultClipboardTemplate({ label: '中午汇报' }, '12:00');
  return {
    expect: { hasLabel: true, hasThreeItems: true, lines: 5 },
    got: {
      hasLabel: /【中午汇报】12:00/.test(t),
      hasThreeItems: /1\) 刚才学了什么/.test(t) && /2\) 卡在哪里/.test(t) && /3\) 接下来做什么/.test(t),
      lines: t.split('\r\n').length,
    },
  };
});

// ---- 跑 ----
let pass = 0;
const rows = [];
for (const c of cases) {
  let got; let err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ case: c.name, ok, expect: got.expect, got: got.got });
}
const lines = ['=== 今日汇报自检（口径一致性 + 无数据不编）==='];
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.case}\n      ${JSON.stringify(r.expect)} → ${JSON.stringify(r.got)}`);
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

'use strict';
/* 统计页「点柱图下钻」自检（正反 + 边界）
   跑法：node scripts\drill-selfcheck.js

   口径来源：**照 PS 线 `ui\WhaleGirl.View.Stats.ps1` + `core\WhaleGirl.Pomodoro.ps1`
   的 `Get-FocusDaySeries`/`Get-FocusMonthSeries` 补回**，实现落在 `stats.js` 的 `buildDrill`。
   用户 2026-10-01 原话：「点近7日，本月时能看到各日的数据，点全部时能看到各月各日的数据。
     一开始展现的数据可以不用那么具体，我再点一下可以展开显示更详细的数据。」
   层级：今日→当天环形；近7天/本月→各日柱→点某天→当天环形；
        全部→各月柱→点某月→该月各日柱→再点某天→当天环形（两级）

   两部分：
     A) **纯逻辑**（脱机、不拉 Electron）：用**现算期望值**对拍 buildDrill 的各层数字与边界
     B) **真机**（走 renderer 探针的真实交互路径）：DOM/结构断言 + 数字对拍 + 重叠检测

   ⚠️ 测试一律 `--no-popup` + 副本库 + 独立 `--lock-suffix`；自己起的进程收尾。 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const st = require('../stats');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const COPY = path.join(ROOT, '_probe-drill', 'state', 'whalegirl.sqlite');
const SUFFIX = '_test';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

const pad = (n) => String(n).padStart(2, '0');
const addDays = (d, n) => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(y, m - 1, dd); t.setDate(t.getDate() + n); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
const todayLocal = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const minOf = (s) => Math.round((s.actual_duration_ms == null ? s.duration_ms : s.actual_duration_ms) / 60000);
const dayOf = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const monthOf = (iso) => dayOf(iso).slice(0, 7);

/* ---------------------------------------------------------------------------
   A) 纯逻辑：用**同一口径现算**期望值，与 buildDrill 的各层逐项对拍
   --------------------------------------------------------------------------- */
function logicChecks() {
  const db = new (require('node:sqlite').DatabaseSync)(COPY, { readOnly: true });
  const sessions = db.prepare(st.FOCUS_ROWS_SQL).all();
  db.close();
  const now = new Date();
  const today = todayLocal(now);

  // 现算辅助（**独立于 buildDrill**，故意手写一遍，才叫对拍）
  const sumRange = (from, to) => {
    const list = sessions.filter((s) => { const d = dayOf(s.started_at); return d >= from && d <= to; });
    return { minutes: list.reduce((a, s) => a + minOf(s), 0), pomodoros: list.length };
  };
  const monthDays = (ym) => {
    const [y, m] = ym.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  };

  // A1 全部 level1 = 各月，且逐月合计 == 现算
  const all1 = st.buildDrill(sessions, 'all', { now });
  const months = [...new Set(sessions.map((s) => monthOf(s.started_at)))].sort();
  const expMonths = months.map((ym) => ({
    key: ym, value: sessions.filter((s) => monthOf(s.started_at) === ym).reduce((a, s) => a + minOf(s), 0),
  }));
  C('A1 全部·level1 是「各月」柱，且逐月分钟与现算一致',
    all1.level === 1 && all1.bucketMode === 'month'
    && JSON.stringify(all1.bars.map((b) => [b.key, b.value])) === JSON.stringify(expMonths.map((b) => [b.key, b.value])),
    { got: all1.bars.map((b) => [b.key, b.value]), expect: expMonths.map((b) => [b.key, b.value]) });

  // A2 全部 level1 的总量 == buildStats('all')
  const bsAll = st.buildStats(sessions, 'all', [], now);
  C('A2 全部·level1 的总番茄/总分钟 == buildStats(\'all\')（同一口径）',
    all1.totalPomodoros === bsAll.totalPomodoros && all1.totalMinutes === bsAll.totalMinutes,
    { drill: [all1.totalPomodoros, all1.totalMinutes], buildStats: [bsAll.totalPomodoros, bsAll.totalMinutes] });

  // A3 点某月 → level2 该月「每天」：**整天数**（含未来日），且合计 == 现算该月
  const someMonth = expMonths.find((m) => m.value > 0).key;   // 有数据的那个月
  const l2 = st.buildDrill(sessions, 'all', { scopeMonth: someMonth, now });
  const expDayCount = monthDays(someMonth);
  const expSum = sumRange(`${someMonth}-01`, `${someMonth}-${pad(expDayCount)}`);
  C('A3 点某月→level2 是该月**每一天**（整天数，含未来日）',
    l2.level === 2 && l2.bucketMode === 'day' && l2.bars.length === expDayCount,
    { month: someMonth, got: l2.bars.length, expect: expDayCount });
  C('A3b level2 该月合计 == 现算（分钟/番茄逐项）',
    l2.totalMinutes === expSum.minutes && l2.totalPomodoros === expSum.pomodoros,
    { got: [l2.totalPomodoros, l2.totalMinutes], expect: [expSum.pomodoros, expSum.minutes] });

  // A4 再点某天 → level3 当天按任务；数字 == 现算当天
  const someDay = l2.bars.find((b) => b.value > 0).key;
  const l3 = st.buildDrill(sessions, 'all', { scopeMonth: someMonth, scopeDay: someDay, now });
  const daySum = sumRange(someDay, someDay);
  const dayByTask = (() => {
    const m = new Map();
    for (const s of sessions.filter((x) => dayOf(x.started_at) === someDay)) {
      const n = s.task_title || '未绑定任务';
      const cur = m.get(n) || { name: n, minutes: 0, pomodoros: 0 };
      cur.minutes += minOf(s); cur.pomodoros += 1; m.set(n, cur);
    }
    return [...m.values()].sort((a, b) => b.minutes - a.minutes);
  })();
  C('A4 再点某天→level3 当天「按任务」，数字与现算逐项一致',
    l3.level === 3 && l3.bucketMode === 'task'
    && l3.totalMinutes === daySum.minutes && l3.totalPomodoros === daySum.pomodoros
    // ⚠️ 比 JSON 要**归一化字段顺序**：实现给的是 {name,pomodoros,minutes}，
    //    我现算那支顺手写成 {name,minutes,pomodoros} —— 语义相同、序列化不同。
    //    第一版直接 JSON.stringify 对拍，于是**假失败**了一次。
    && JSON.stringify(l3.taskSlices.map((t) => [t.name, t.minutes, t.pomodoros]))
    === JSON.stringify(dayByTask.map((t) => [t.name, t.minutes, t.pomodoros])),
    { day: someDay, got: l3.taskSlices, expect: dayByTask });

  // A5 近7天 level1 = 各日（含 0），点某天 → level3
  const w1 = st.buildDrill(sessions, 'week', { now });
  const wFrom = addDays(today, -6);
  C('A5 近7天·level1 是 7 根「各日」柱（含 0，从今天-6 起）',
    w1.level === 1 && w1.bucketMode === 'day' && w1.bars.length === 7 && w1.bars[0].key === wFrom,
    { len: w1.bars.length, first: w1.bars[0] && w1.bars[0].key, expectFirst: wFrom });

  // A6 本月 level1 = 本月 1 号 → 今天（PS 口径），**不是**整月 31 天
  const m1 = st.buildDrill(sessions, 'month', { now });
  C('A6 本月·level1 = 1 号→今天（与 PS 的 month 区间一致，不是整月）',
    m1.level === 1 && m1.bars.length === Number(today.slice(8, 10))
    && m1.bars[0].key === `${today.slice(0, 7)}-01` && m1.bars[m1.bars.length - 1].key === today,
    { len: m1.bars.length, first: m1.bars[0] && m1.bars[0].key, last: m1.bars[m1.bars.length - 1] && m1.bars[m1.bars.length - 1].key });

  // A7 ★边界：**空柱不可点**（clickable=false），有数据的才 true
  const clickOk = all1.bars.every((b) => b.clickable === (b.value > 0));
  C('A7 ★边界：空柱 clickable=false、有数据=true（界面据此不注册点击）',
    clickOk, { bars: all1.bars.map((b) => [b.key, b.value, b.clickable]) });

  // A8 未来日标 isFuture（PS 的 IsFuture 同义）。
  // ⚠️ 得挑一个**真的含未来日**的视图：本周/本月的 level1 只铺到"今天"为止，
  //    不会有未来日；**点进某个月**（整天数）才会。第一版我拿 month 的 level1 去验，
  //    于是 futureCount=0 → 假失败。
  const nextMonth = (() => { const [y, m] = today.split('-').map(Number); const d = new Date(y, m, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; })();
  const l2f = st.buildDrill(sessions, 'all', { scopeMonth: nextMonth, now });
  const futureDays = l2f.bars.filter((b) => b.isFuture).map((b) => b.key);
  C('A8 未来日 isFuture=true（点进某月后，该月未来的天都要标出来）',
    l2f.bars.length > 0 && l2f.bars.every((b) => b.isFuture === (b.key > today)) && futureDays.length > 0,
    { month: nextMonth, futureCount: futureDays.length, first: futureDays[0], total: l2f.bars.length });

  // A9 空月：点一个没有数据的月 → level2 全 0、无一个可点
  const emptyMonth = '2020-01';
  const l2e = st.buildDrill(sessions, 'all', { scopeMonth: emptyMonth, now });
  C('A9 ★边界：点空月 → 该月每天都是 0、**一个都不可点**',
    l2e.level === 2 && l2e.bars.length === 31 && l2e.bars.every((b) => b.value === 0 && !b.clickable),
    { len: l2e.bars.length, clickable: l2e.bars.filter((b) => b.clickable).length });

  // A10 空天：scopeDay 落在没数据的日子 → level3 空环形（不是报错）
  const emptyDay = '2020-01-01';
  const l3e = st.buildDrill(sessions, 'all', { scopeDay: emptyDay, now });
  C('A10 ★边界：点空天 → level3 空环形（totalMinutes=0、slices=[]，不报错）',
    l3e.level === 3 && l3e.totalMinutes === 0 && l3e.taskSlices.length === 0 && l3e.canGoBack,
    { level: l3e.level, minutes: l3e.totalMinutes, slices: l3e.taskSlices.length });

  // A11 今日 = 当天环形（**没有柱子**，PS 口径）
  const t1 = st.buildDrill(sessions, 'today', { now });
  const tf = st.todayFocus(sessions, now);
  C('A11 今日 = 当天按任务环形（**无柱子**），数字与 todayFocus 一致',
    t1.bucketMode === 'task' && t1.bars.length === 0
    && t1.totalMinutes === tf.minutes && t1.totalPomodoros === tf.pomodoros && t1.canGoBack === false,
    { mode: t1.bucketMode, bars: t1.bars.length, got: [t1.totalPomodoros, t1.totalMinutes], expect: [tf.pomodoros, tf.minutes] });

  // A12 canGoBack：level1 无返回、level2/3 有返回（界面据此显示「‹ 返回上一级」）
  C('A12 canGoBack：最外层 false、下钻层 true',
    all1.canGoBack === false && l2.canGoBack === true && l3.canGoBack === true,
    { l1: all1.canGoBack, l2: l2.canGoBack, l3: l3.canGoBack });
}

/* ---------------------------------------------------------------------------
   B) 真机：走 renderer 探针（与用户点击同一条路）
   --------------------------------------------------------------------------- */
function machineChecks() {
  const spec = {
    steps: [
      { name: '全部·最外层各月', tab: 'stats', period: 'all' },
      { name: '全部→点有数据的月', tab: 'stats', period: 'all', drillActions: [{ click: '__MONTH__' }] },
      { name: '→再点有数据的天(当天环形)', tab: 'stats', period: 'all', drillActions: [{ click: '__MONTH__' }, { click: '__DAY__' }] },
      { name: '→返回一次(回该月)', tab: 'stats', period: 'all', drillActions: [{ click: '__MONTH__' }, { click: '__DAY__' }, { back: true }] },
      { name: '→返回两次(回各月)', tab: 'stats', period: 'all', drillActions: [{ click: '__MONTH__' }, { click: '__DAY__' }, { back: true }, { back: true }] },
      { name: '★边界:点空月不进下钻', tab: 'stats', period: 'all', drillActions: [{ click: '2020-01' }] },
      { name: '★边界:点有数据的柱才进下钻', tab: 'stats', period: 'all', drillActions: [{ click: '__MONTH__' }] },
      { name: '★边界:下钻后切周期回最外层', tab: 'stats', period: 'month', drillActions: [] },
      { name: '近7天·最外层', tab: 'stats', period: 'week' },
    ],
  };
  // 用副本库跑真机（红线：真库只读）
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  fs.copyFileSync(REAL, COPY);

  // 先从副本算出"该点哪个有数据的月/天"，写进 spec
  const db = new (require('node:sqlite').DatabaseSync)(COPY, { readOnly: true });
  const sessions = db.prepare(st.FOCUS_ROWS_SQL).all();
  db.close();
  const now = new Date();
  const a1 = st.buildDrill(sessions, 'all', { now });
  const mKey = (a1.bars.find((b) => b.clickable) || {}).key;
  const a2 = st.buildDrill(sessions, 'all', { scopeMonth: mKey, now });
  const dKey = (a2.bars.find((b) => b.clickable) || {}).key;
  const raw = JSON.stringify(spec).replace(/__MONTH__/g, mKey).replace(/__DAY__/g, dKey);
  const specPath = path.join(EV, 'probe-drill-selfcheck.json');
  fs.writeFileSync(specPath, raw, 'utf8');

  const outPath = path.join(EV, 'drill-selfcheck-machine.json');
  fs.rmSync(outPath, { force: true });
  spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
    '--app=.', '--role=drill-sc', `--probe=${path.relative(ROOT, specPath)}`, `--out=${path.relative(ROOT, outPath)}`,
    '--delay=1800', '--timeout-ms=200000', '--fresh', '--no-popup', '--no-takeover', `--lock-suffix=${SUFFIX}`],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'ignore' });

  let j = null;
  try { j = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch (e) {
    C('B0 真机探针能跑出结果', false, { error: e.message });
    return {};
  }
  const D = {};
  for (const r of j.results || []) D[r.name] = r.probe && r.probe.drill;

  const g = (n) => D[n] || null;
  const o1 = g('全部·最外层各月');
  const o2 = g('全部→点有数据的月');
  const o3 = g('→再点有数据的天(当天环形)');
  const o4 = g('→返回一次(回该月)');
  const o5 = g('→返回两次(回各月)');
  const o7 = g('★边界:下钻后切周期回最外层');
  const o8 = g('近7天·最外层');

  C('B1 全部·最外层：level1/月柱、无返回按钮、柱子真的画出来了',
    !!o1 && o1.level === 1 && o1.bucketMode === 'month' && o1.canGoBack === false
    && o1.backBtnInDom === false && o1.chart && o1.chart.svg === true && o1.barHitCount > 0,
    o1 && { level: o1.level, mode: o1.bucketMode, back: o1.backBtnInDom, chart: o1.chart, hits: o1.barHitCount });
  C('B2 点某月→该月各日：level2/日柱 + 「‹ 返回上一级」出现在 DOM',
    !!o2 && o2.level === 2 && o2.bucketMode === 'day' && o2.canGoBack === true && o2.backBtnInDom === true
    && o2.scope.month === mKey && o2.chart && o2.chart.svg === true,
    o2 && { level: o2.level, mode: o2.bucketMode, back: o2.backBtnInDom, scope: o2.scope, chart: o2.chart });
  C('B3 再点某天→当天按任务环形：level3/task、柱子卡消失、环形出现、返回按钮在',
    !!o3 && o3.level === 3 && o3.bucketMode === 'task'
    && o3.hasChartArea === false && o3.hasDonutArea === true && o3.donut && o3.donut.svg === true
    && o3.backBtnInDom === true,
    o3 && { level: o3.level, mode: o3.bucketMode, hasChart: o3.hasChartArea, hasDonut: o3.hasDonutArea, donut: o3.donut, back: o3.backBtnInDom });
  C('B4 返回一次 → 回到该月各日（level2，day 清空、month 保留）',
    !!o4 && o4.level === 2 && o4.scope.month === mKey && o4.scope.day === null && o4.backBtnInDom === true,
    o4 && { level: o4.level, scope: o4.scope });
  C('B5 ★两级下钻连按两次返回 → 回到最外层各月（month 也清空、无返回按钮）',
    !!o5 && o5.level === 1 && o5.scope.month === null && o5.scope.day === null && o5.canGoBack === false && o5.backBtnInDom === false,
    o5 && { level: o5.level, scope: o5.scope, back: o5.backBtnInDom });
  C('B6 ★边界：切周期自动回最外层（不带上一个周期的下钻态）',
    !!o7 && o7.level === 1 && o7.scope.month === null && o7.scope.day === null && o7.canGoBack === false,
    o7 && { level: o7.level, scope: o7.scope });
  C('B7 近7天·最外层：level1/日柱、7 根',
    !!o8 && o8.level === 1 && o8.bucketMode === 'day' && (o8.bars || []).length === 7,
    o8 && { level: o8.level, mode: o8.bucketMode, bars: (o8.bars || []).length });

  // B8 数字对拍：真机读到的下钻数字 vs 现算
  const db2 = new (require('node:sqlite').DatabaseSync)(COPY, { readOnly: true });
  const sess2 = db2.prepare(st.FOCUS_ROWS_SQL).all();
  db2.close();
  const now2 = new Date();
  const expMonth = st.buildDrill(sess2, 'all', { scopeMonth: mKey, now: now2 });
  const expDay = st.buildDrill(sess2, 'all', { scopeMonth: mKey, scopeDay: dKey, now: now2 });
  C('B8 ★真机下钻态数字 == 现算期望值（该月：分钟/番茄逐项）',
    !!o2 && o2.totalMinutes === expMonth.totalMinutes && o2.totalPomodoros === expMonth.totalPomodoros,
    { got: o2 && [o2.totalPomodoros, o2.totalMinutes], expect: [expMonth.totalPomodoros, expMonth.totalMinutes] });
  C('B8b ★真机某天环形数字 == 现算期望值（分钟/番茄 + 任务明细）',
    !!o3 && o3.totalMinutes === expDay.totalMinutes && o3.totalPomodoros === expDay.totalPomodoros
    && JSON.stringify(o3.taskSlices) === JSON.stringify(expDay.taskSlices),
    { got: o3 && { m: o3.totalMinutes, p: o3.totalPomodoros, s: o3.taskSlices }, expect: { m: expDay.totalMinutes, p: expDay.totalPomodoros, s: expDay.taskSlices } });
  C('B9 ★断言落在产物上：该天环形的图例文本含任务名与「番茄 · 分」',
    !!o3 && /番茄 · \d+ 分/.test(o3.legendText || '') && /按任务分配|按任务/.test(o3.titleText || ''),
    o3 && { legend: (o3.legendText || '').slice(0, 80), title: o3.titleText });

  return { mKey, dKey, D };
}

/* ---- 跑 ---- */
console.log('=== 统计页下钻自检 ===');
fs.mkdirSync(EV, { recursive: true });
// ⚠️ 副本库必须在**任何**读库之前备好（第一版先跑逻辑检查再 copy，直接 "unable to open database file"）
fs.mkdirSync(path.dirname(COPY), { recursive: true });
fs.copyFileSync(REAL, COPY);
logicChecks();
const machine = machineChecks();

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 统计页下钻自检（纯逻辑 + 真机交互 + 数字对拍）==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
if (machine && machine.mKey) lines.push(`（本次用的有数据月=${machine.mKey} 天=${machine.dKey}）`);

fs.writeFileSync(path.join(EV, 'drill-selfcheck.json'),
  JSON.stringify({ cases, pass, total: cases.length, machineKeys: { month: machine && machine.mKey, day: machine && machine.dKey } }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'drill-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

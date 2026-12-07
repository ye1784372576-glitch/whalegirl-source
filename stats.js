'use strict';

/* ===========================================================================
   统计口径（**唯一实现**，main.js 与独立自检脚本都用这一份）
   ===========================================================================
   照抄 WPF 线 / 原 PowerShell 口径，**不许漂**：
     · 只算 phase='focus' AND completed=1 的会话
     · 分钟取 actual_duration_ms，缺失（null）才回退 duration_ms
     · 按**本地时区**（UTC+8）分日 / 分月 —— 库里的 started_at 是 Z 结尾的 UTC 串，
       必须先 new Date() 再用本地 getFullYear/getMonth/getDate 取，**不能切字符串**
     · 「近 7 天」= 含今天在内的最近 7 个自然日
     · 任务维度**按任务名聚合**（两条同名「背单词」合并成一行，这是既定契约）

   基线自检值（2026-10-09 实测，用于回归）：
     全部 275 分 / 11 个 · 近 7 天 50 分 / 2 个 · 今日 0
     任务「背单词」275 分 / 11 个 · 2026-09 = 225 分 / 9 个 · 2026-10 = 50 分 / 2 个
   =========================================================================== */

const FOCUS_ROWS_SQL = `
  SELECT s.id, s.task_id, s.started_at, s.ended_at, s.duration_ms, s.actual_duration_ms,
         COALESCE(t.title, '未绑定任务') AS task_title
  FROM timer_sessions s
  LEFT JOIN tasks t ON t.id = s.task_id
  WHERE s.phase = 'focus' AND s.completed = 1
`;

/** 分钟数：actual_duration_ms 优先，缺失回退 duration_ms。四舍五入到整分。 */
function minutesOf(row) {
  const ms = row.actual_duration_ms == null ? row.duration_ms : row.actual_duration_ms;
  return Math.round((Number(ms) || 0) / 60000);
}

const pad = (n) => String(n).padStart(2, '0');

/** UTC ISO 串 → 本地日 'YYYY-MM-DD'。 */
function localDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** UTC ISO 串 → 本地月 'YYYY-MM'。 */
function localMonth(iso) {
  const day = localDay(iso);
  return day ? day.slice(0, 7) : null;
}

/** 本地「今天」的 'YYYY-MM-DD'。注意别用 toISOString().slice(0,10)（那是 UTC 日）。 */
function todayLocal(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 'YYYY-MM-DD' + N 天 → 'YYYY-MM-DD'（按本地日历加，跨月由 Date 处理）。 */
function addDays(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function daySpan(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((new Date(ty, tm - 1, td) - new Date(fy, fm - 1, fd)) / 86400000) + 1;
}

/** 一个周期的判定区间（本地日）。'all' → null 表示不限。 */
function periodRange(period, today) {
  const monthStart = today.slice(0, 7) + '-01';
  if (period === 'today') return { from: today, to: today };
  if (period === 'week') return { from: addDays(today, -6), to: today };
  if (period === 'month') return { from: monthStart, to: today };
  if (period === 'year') return { from: today.slice(0, 4) + '-01-01', to: today };
  return null; // all
}

function inRange(day, range) {
  if (!range) return true;
  return day != null && day >= range.from && day <= range.to;
}

/**
 * 统计总览。
 * @param {object[]} sessions loadFocusSessions() 的结果
 * @param {string} period today|week|month|year|all
 * @param {object[]} completedTaskIds 已完成任务的 [{id}]，用于「完成任务」计数（可省）
 * @param {Date} now 便于自检注入固定时刻
 */
function buildStats(sessions, period = 'all', completedTaskIds = [], now = new Date()) {
  const today = todayLocal(now);
  const range = periodRange(period, today);

  const filtered = sessions.filter((s) => inRange(localDay(s.started_at), range));

  const totalPomodoros = filtered.length;
  const totalMinutes = filtered.reduce((a, s) => a + minutesOf(s), 0);

  // 完成任务数：已完成的任务里，其 id 出现在本周期会话中的
  const inScope = new Set(filtered.map((s) => s.task_id).filter(Boolean));
  const completedTasks = completedTaskIds.filter((t) => inScope.has(t.id)).length;

  // ---- 分桶 ----
  const byDay = new Map();
  for (const s of filtered) {
    const d = localDay(s.started_at);
    if (d) byDay.set(d, (byDay.get(d) || 0) + minutesOf(s));
  }
  const byMonth = new Map();
  for (const s of filtered) {
    const m = localMonth(s.started_at);
    if (m) byMonth.set(m, (byMonth.get(m) || 0) + minutesOf(s));
  }

  let bucketMode = period === 'year' || period === 'all' ? 'month' : 'day';
  const bars = [];

  if (bucketMode === 'day') {
    const days = [...byDay.keys()].sort();
    const from = range ? range.from : (days[0] || today);
    const to = range ? range.to : (days[days.length - 1] || today);
    if (period === 'all' && daySpan(from, to) > 62) bucketMode = 'month';
    else {
      for (let d = from; d <= to; d = addDays(d, 1)) bars.push({ key: d, value: byDay.get(d) || 0 });
    }
  }
  if (bucketMode === 'month') {
    const months = [...byMonth.keys()].sort();
    let from, to;
    if (period === 'year') { from = today.slice(0, 4) + '-01'; to = today.slice(0, 7); }
    else if (period === 'all') { from = months[0] || today.slice(0, 7); to = months[months.length - 1] || today.slice(0, 7); }
    else { from = months[0] || today.slice(0, 7); to = months[months.length - 1] || today.slice(0, 7); }
    let [y, m] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);
    while (y < ty || (y === ty && m <= tm)) {
      const key = `${y}-${pad(m)}`;
      bars.push({ key, value: byMonth.get(key) || 0 });
      m += 1; if (m > 12) { m = 1; y += 1; }
    }
  }

  const peak = bars.reduce((a, b) => (b.value > a.value ? b : a), { key: null, value: 0 });

  // ---- 任务维度：按**任务名**聚合 ----
  const byTask = new Map();
  for (const s of filtered) {
    const name = s.task_title || '未绑定任务';
    const cur = byTask.get(name) || { name, pomodoros: 0, minutes: 0 };
    cur.pomodoros += 1;
    cur.minutes += minutesOf(s);
    byTask.set(name, cur);
  }
  const taskSlices = [...byTask.values()].sort((a, b) => b.minutes - a.minutes);

  // ---- 有数据的周期（给「有数据回退」用）----
  const available = { today: false, week: false, month: false, year: false, all: sessions.length > 0 };
  const rToday = periodRange('today', today);
  const rWeek = periodRange('week', today);
  const rMonth = periodRange('month', today);
  const rYear = periodRange('year', today);
  for (const s of sessions) {
    const d = localDay(s.started_at);
    if (!d) continue;
    if (inRange(d, rToday)) available.today = true;
    if (inRange(d, rWeek)) available.week = true;
    if (inRange(d, rMonth)) available.month = true;
    if (inRange(d, rYear)) available.year = true;
  }

  let rangeLabel;
  if (bars.length) rangeLabel = bars.length === 1 ? bars[0].key : `${bars[0].key} ~ ${bars[bars.length - 1].key}`;
  else rangeLabel = range ? `${range.from} ~ ${range.to}` : today;

  return {
    period, bucketMode,
    bucketLabel: bucketMode === 'day' ? '每日专注（分钟）' : '每月专注（分钟）',
    totalPomodoros, totalMinutes, completedTasks,
    bars, peak: { key: peak.value > 0 ? peak.key : null, value: peak.value },
    taskSlices, rangeLabel, available,
  };
}

/* ===========================================================================
   统计页「下钻」口径 —— **照 PS 线 `WhaleGirl.View.Stats.ps1` + `Get-FocusDaySeries`/
   `Get-FocusMonthSeries`/`Get-TaskFocusStats` 的原口径补回**，不另创一套。
   ===========================================================================
   用户 2026-10-01 原话：「点近7日，本月时能看到各日的数据，点全部时能看到各月各日的数据。
     一开始展现的数据可以不用那么具体，我再点一下可以展开显示更详细的数据。」
   层级（PS 线定义）：
     · 今日              → **就叫「今日」**，直接给当天按任务的环形（KPI 也在这一层）
     · 近7天 / 本月      → 各**日**柱 → 点某天 → 该天按任务环形
     · 全部              → 各**月**柱 → 点某月 → 该月各**日**柱 → 再点某天 → 该天环形（两级）
   `level` 语义：1 = 周期视图（柱子）／2 = 某月视图（柱子）／3 = 某天视图（环形）
   **口径复用**：本函数**只调 buildStats**（同一套 FOCUS_ROWS_SQL 过滤、minutesOf、
   localDay/localMonth、按任务名聚合），所以下钻态的数字与"用同一口径现算"必然一致。
   两个必须与 PS 对齐的**边界**：
     · **月的日柱是整天数**：PS 的 month 区间是 `[1号, 下月1号)`，所以 10 月给 **31 根**
       （含未来日，`isFuture=true`）；近 7 天/全部里的月则只到"有数据/今天"为止。
     · **空柱不可点**：`value === 0` 的桶 `clickable=false`，界面据此**不注册点击**
       （不能做成"点了没反应"）。
   =========================================================================== */
/**
 * @param {object[]} sessions
 * @param {string} period 'today'|'week'|'month'|'year'|'all'
 * @param {object} opts {scopeMonth:'YYYY-MM'|null, scopeDay:'YYYY-MM-DD'|null, now}
 * @returns {{level:number, period:string, bucketMode:'day'|'month'|'task',
 *            bucketLabel:string, caption:string, bars:object[], peak:object,
 *            taskSlices:object[], totalPomodoros:number, totalMinutes:number,
 *            completedTasks:number, canGoBack:boolean, rangeLabel:string}}
 */
function buildDrill(sessions, period = 'all', opts = {}) {
  const now = opts.now || new Date();
  const today = todayLocal(now);
  const scopeMonth = opts.scopeMonth || null;
  const scopeDay = opts.scopeDay || null;

  /** 一天/一月的桶：**按任务名**聚合出该范围的明细（与统计页同一契约）。 */
  const sliceOf = (list) => {
    const byName = new Map();
    for (const s of list) {
      const name = s.task_title || '未绑定任务';
      const cur = byName.get(name) || { name, pomodoros: 0, minutes: 0 };
      cur.pomodoros += 1;
      cur.minutes += minutesOf(s);
      byName.set(name, cur);
    }
    return [...byName.values()].sort((a, b) => b.minutes - a.minutes);
  };
  const sumMin = (list) => list.reduce((a, s) => a + minutesOf(s), 0);

  /** 把 [from,to]（含端点，YYYY-MM-DD）铺成每日桶，填 byDay 的值。 */
  const dayBars = (from, to, list) => {
    const byDay = new Map();
    for (const s of list) {
      const d = localDay(s.started_at);
      if (d) byDay.set(d, (byDay.get(d) || 0) + minutesOf(s));
    }
    const out = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const v = byDay.get(d) || 0;
      const [y, m, dd] = d.split('-').map(Number);
      out.push({
        key: d, value: v, label: `${m}/${dd}`, title: `${y} 年 ${m} 月 ${dd} 日`,
        isFuture: d > today, clickable: v > 0,
      });
    }
    return out;
  };
  /** 把 [from,to]（含端点，YYYY-MM）铺成每月桶。 */
  const monthBars = (from, to, list) => {
    const byMonth = new Map();
    for (const s of list) {
      const m = localMonth(s.started_at);
      if (m) byMonth.set(m, (byMonth.get(m) || 0) + minutesOf(s));
    }
    const out = [];
    let [y, m] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);
    while (y < ty || (y === ty && m <= tm)) {
      const key = `${y}-${pad(m)}`;
      const v = byMonth.get(key) || 0;
      out.push({
        key, value: v, label: `${m} 月`, title: `${y} 年 ${m} 月`,
        isFuture: key > today.slice(0, 7), clickable: v > 0,
      });
      m += 1; if (m > 12) { m = 1; y += 1; }
    }
    return out;
  };

  const monthEnd = (ym) => {
    const [y, m] = ym.split('-').map(Number);
    const last = new Date(y, m, 0).getDate();       // 该月最后一天
    return `${y}-${pad(m)}-${pad(last)}`;
  };

  // ---- level 3：某一天的按任务环形 ----
  if (scopeDay) {
    const list = sessions.filter((s) => localDay(s.started_at) === scopeDay);
    const slices = sliceOf(list);
    const [y, m, d] = scopeDay.split('-').map(Number);
    return {
      level: 3, period, bucketMode: 'task',
      bucketLabel: `${m} 月 ${d} 日 · 按任务分配`,
      caption: `${m} 月 ${d} 日 · 按任务分配`,
      bars: [], peak: { key: null, value: 0 }, taskSlices: slices,
      totalPomodoros: list.length, totalMinutes: sumMin(list), completedTasks: 0,
      canGoBack: true, rangeLabel: scopeDay,
    };
  }

  // ---- level 2：某月的每日柱子（**整天数**，含未来日）----
  if (scopeMonth) {
    const from = `${scopeMonth}-01`;
    const to = monthEnd(scopeMonth);
    const list = sessions.filter((s) => {
      const day = localDay(s.started_at);
      return day && day >= from && day <= to;
    });
    const bars = dayBars(from, to, list);
    const peak = bars.reduce((a, b) => (b.value > a.value ? b : a), { key: null, value: 0 });
    const [y, m] = scopeMonth.split('-').map(Number);
    return {
      level: 2, period, bucketMode: 'day',
      bucketLabel: `${y} 年 ${m} 月 · 每日专注（分钟）`,
      caption: `${y} 年 ${m} 月 · 每日专注（分钟）`,
      bars, peak: { key: peak.value > 0 ? peak.key : null, value: peak.value },
      taskSlices: sliceOf(list),
      totalPomodoros: list.length, totalMinutes: sumMin(list), completedTasks: 0,
      canGoBack: true, rangeLabel: `${from} ~ ${to}`,
    };
  }

  // ---- level 1：周期视图 ----
  const s = buildStats(sessions, period, [], now);
  if (period === 'all') {
    // 「全部」先看各月（PS 口径）；buildStats 在 all 且跨度 >62 天时已经是月桶，
    // 但为了与 PS 一致（**一律先看各月**），这里显式按月重铺。
    const list = sessions;
    const months = [...new Set(list.map((x) => localMonth(x.started_at)).filter(Boolean))].sort();
    const from = months[0] || today.slice(0, 7);
    const to = months[months.length - 1] || today.slice(0, 7);
    const bars = monthBars(from, to, list);
    const peak = bars.reduce((a, b) => (b.value > a.value ? b : a), { key: null, value: 0 });
    return {
      level: 1, period, bucketMode: 'month',
      bucketLabel: '每月专注（分钟）',
      caption: '每月专注（分钟）（点柱子看当月每天）',
      bars, peak: { key: peak.value > 0 ? peak.key : null, value: peak.value },
      taskSlices: s.taskSlices,
      totalPomodoros: s.totalPomodoros, totalMinutes: s.totalMinutes, completedTasks: s.completedTasks,
      canGoBack: false, rangeLabel: `${from} ~ ${to}`,
    };
  }
  // today → **没有柱子**，就是当天按任务环形（PS 线：今日直接给当天饼图）
  if (period === 'today') {
    return {
      level: 3, period, bucketMode: 'task',
      bucketLabel: '今日 · 按任务分配',
      caption: '今日 · 按任务分配',
      bars: [], peak: { key: null, value: 0 }, taskSlices: s.taskSlices,
      totalPomodoros: s.totalPomodoros, totalMinutes: s.totalMinutes, completedTasks: s.completedTasks,
      canGoBack: false, rangeLabel: today,
    };
  }
  // week / month / year → 各自口径的柱子
  const cap = period === 'week' ? '近 7 天 · 每日专注（分钟）'
    : period === 'month' ? '本月 · 每日专注（分钟）'
      : s.bucketLabel;
  return {
    level: 1, period, bucketMode: s.bucketMode,
    bucketLabel: s.bucketLabel,
    caption: cap,
    bars: s.bars, peak: s.peak, taskSlices: s.taskSlices,
    totalPomodoros: s.totalPomodoros, totalMinutes: s.totalMinutes, completedTasks: s.completedTasks,
    canGoBack: false, rangeLabel: s.rangeLabel,
  };
}

/** 今天这一天的专注汇总（番茄钟页 KPI / 侧栏脚注用）。 */function todayFocus(sessions, now = new Date()) {
  const today = todayLocal(now);
  const todays = sessions.filter((s) => localDay(s.started_at) === today);
  return { date: today, pomodoros: todays.length, minutes: todays.reduce((a, s) => a + minutesOf(s), 0) };
}

/**
 * 番茄钟页要的「每任务真实番茄数 / 分钟」+ 休息节奏等。
 *
 * ⚠️ 聚合口径是**按任务名**，不是按 task_id —— 与统计页同一契约。
 * 真库里有两条同名「背单词」（task-574b… 已完成 / task-65bc… 未完成），
 * 若按 id 分组就会裂成「1 番茄 · 25 分」和「10 番茄 · 250 分」两行，
 * 而契约要求它们合并成「11 番茄 · 275 分」一行。
 */
function pomodoroBreakdown(sessions, now = new Date()) {
  const t = todayLocal(now);
  const bundle = () => ({ pomodoros: 0, minutes: 0, todayPomodoros: 0, todayMinutes: 0 });
  const byName = new Map();

  for (const s of sessions) {
    const name = s.task_title || '未绑定任务';
    const cur = byName.get(name) || bundle();
    const mins = minutesOf(s);
    cur.pomodoros += 1;
    cur.minutes += mins;
    if (localDay(s.started_at) === t) {
      cur.todayPomodoros += 1;
      cur.todayMinutes += mins;
    }
    byName.set(name, cur);
  }
  return { byName };
}

module.exports = {
  FOCUS_ROWS_SQL,
  minutesOf, localDay, localMonth, todayLocal, addDays,
  buildStats, todayFocus, pomodoroBreakdown, buildDrill,
};

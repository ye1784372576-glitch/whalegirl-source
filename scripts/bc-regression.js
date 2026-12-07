'use strict';
/* 视觉方向「B 加 C」落地后的完整回归（**一条命令跑完**）
   跑法：node scripts\bc-regression.js
   为什么要一条命令：上一轮我用"截图→肉眼→发现下一个问题"串行排错，返工 6 次。
   这次把已知的不变量一次全查：DOM 断言 / 统计口径 / 默认页签 / 溢出 / 时间轴边界 /
   错误态 / 窄窗截图 / 真库 SHA。 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const REL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

function runProbe(role, spec, out, extra = []) {
  const outPath = path.join(EV, out);
  try { fs.rmSync(outPath, { force: true }); } catch { }
  const args = [path.join(__dirname, 'run-electron.js'), '--app=.', `--role=${role}`,
    `--probe=${path.join('_evidence', spec)}`, `--out=${path.join('_evidence', out)}`,
    '--delay=1400', '--timeout-ms=150000', '--fresh', '--no-popup', '--no-takeover',
    '--lock-suffix=_probe', ...extra];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { return { error: (r.stderr || '').slice(-400) }; }
}

function sha256(p) {
  const crypto = require('node:crypto');
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase(); }
  catch { return null; }
}

/* 统计口径的"应有值"要**现算**，不能写死。
   ⚠️ 踩过：`近7天 = 2 番茄 / 50 分` 是 2026-10-10 那天的值；跨过午夜到 10-11 后，
      近 7 天窗口变成 10-05~10-11，把 10-04 那次 25 分钟挤出去了 → 页面上变成 1/25，
      而**页面是对的**、是我的静态基线过期了。所以这里用 stats.js（同一口径）现算期望值，
      再和页面对拍 —— 这样日期怎么滚都不会假红。 */
function expectedStats() {
  const { DatabaseSync } = require('node:sqlite');
  const st = require('../stats');
  const db = new DatabaseSync(REL, { readOnly: true });
  const sessions = db.prepare(st.FOCUS_ROWS_SQL).all();
  db.close();
  const now = new Date();
  const out = {};
  for (const p of ['today', 'week', 'month', 'year', 'all']) {
    const s = st.buildStats(sessions, p, [], now);
    out[p] = { pomodoros: s.totalPomodoros, minutes: s.totalMinutes, rangeLabel: s.rangeLabel };
  }
  return out;
}

// ---------- 前置：真库基线 ----------
const shaBefore = sha256(REL);
const mtimeBefore = fs.statSync(REL).mtime.toISOString();

// ---------- ① DOM 断言（四页）+ 统计口径 ----------
const dom = runProbe('bcdom', 'probe-spec.json', 'bc-dom.json');
const T = {};
for (const r of (dom.results || [])) T[r.name] = r.probe;
const gR = T['提醒页(默认)']; const gP = T['番茄钟']; const gW = T['统计-近7天'];
const gA = T['统计-全部']; const gT = T['统计-今日']; const gY = T['统计-今年']; const gAb = T['关于'];

C('DOM 断言：七步都取到数据（无异常）', !!(gR && gP && gW && gA && gT && gY && gAb), { steps: Object.keys(T) });
if (gR) {
  C('默认页签 = 提醒', gR.navActive === '定时提醒', { navActive: gR.navActive });
  C('提醒条数 = 10（真库）', gR.reminders === 10, { reminders: gR.reminders });
  C('表头「共 10 条 · 启用 10 条」（B+C 里为腾出按钮空间缩短了措辞，但保留"条"）', /共 10 条 · 启用 10 条/.test(gR.text || ''), {});
  C('命中真库（不是 _probe 副本）', gR.statsSummary && gR.statsSummary.appInfo.dbPath === REL, { dbPath: gR.statsSummary && gR.statsSummary.appInfo.dbPath });
  C('提醒行无内部主键（rem-xxx 不许出现在 UI）', !/rem-[0-9a-f]{6}/.test(gR.text || ''), {});
  C('提醒行没有"共 — 条"这种占位符被读成数字', !/共\s*—\s*条/.test(gR.text || ''), {});
  // 时间轴：已过/未到的结构性不变量
  const w = gR.remWhen;
  C('时间轴：每一行都有 is-past/is-next/is-future 之一', !!w && w.counts.unknown === 0, w && w.counts);
  C('时间轴：**恰好一条** is-next', !!w && w.counts.next === 1, w && w.counts);
  C('时间轴：past + next + future = 行数', !!w && (w.counts.past + w.counts.next + w.counts.future) === w.list.length, w && { counts: w.counts, rows: w.list.length });
  C('时间轴：is-next 那一条的时间 == 页头「下一次」的时间', !!w && w.list.some((x) => x.when === 'is-next' && x.time === w.nextTime), w && { nextTime: w.nextTime, rows: w.list.map((x) => x.time + ':' + x.when) });
  C('时间轴：已过的都在 is-next 之前（分钟序单调）', !!w && (() => {
    const toMin = (t) => { const m = /^(\d+):(\d+)$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : NaN; };
    const idx = w.list.findIndex((x) => x.when === 'is-next');
    if (idx < 0) return false;
    const before = w.list.slice(0, idx).every((x) => x.when === 'is-past');
    const after = w.list.slice(idx + 1).every((x) => x.when === 'is-future');
    return before && after && toMin(w.list[idx].time) === w.threshold;
  })(), w && { threshold: w.threshold, nextTime: w.nextTime });
  // 溢出：提醒页**列表内部可滚**、内容区不滚
  C('溢出：提醒页内容区不滚（列表自己滚）', gR.contentScroll && gR.contentScroll.overflows === false, gR.contentScroll);
}
// 先现算"应有的统计值"（同一口径），后面逐项对拍 —— 日期滚动不会造成假红
const EXP = expectedStats();
C('统计口径：现算期望值可用（区间标签 + 数字）', !!EXP.week && !!EXP.month, EXP);

if (gP) C(`番茄钟 ${EXP.all.pomodoros} 番茄 · ${EXP.all.minutes} 分（全部，按任务名聚合）`,
  new RegExp(`背单词 ${EXP.all.pomodoros} 番茄 · ${EXP.all.minutes} 分`).test(gP.text || ''),
  { expect: `${EXP.all.pomodoros} 番茄 · ${EXP.all.minutes} 分`, head: (gP.text || '').replace(/\s+/g, ' ').slice(0, 160) });
if (gW) C(`近7天 ${EXP.week.pomodoros} 番茄 / ${EXP.week.minutes} 分钟（现算，区间 ${EXP.week.rangeLabel}）`,
  new RegExp(`${EXP.week.pomodoros} 番茄数`).test(gW.text || '') && new RegExp(`${EXP.week.minutes} 专注分钟`).test(gW.text || ''),
  { expect: `${EXP.week.pomodoros}/${EXP.week.minutes}`, head: (gW.text || '').replace(/\s+/g, ' ').slice(0, 200) });
if (gA) C(`全部 ${EXP.all.pomodoros} 番茄 / ${EXP.all.minutes} 分 + 峰值 225 分 9月`,
  new RegExp(`${EXP.all.pomodoros} 番茄数`).test(gA.text || '') && /峰值 225 分 · 9月/.test(gA.text || ''),
  { expect: `${EXP.all.pomodoros}/${EXP.all.minutes}` });
if (gT) C(`今日 ${EXP.today.pomodoros} 番茄 / ${EXP.today.minutes} 分钟 + 当天环形（无柱子）`,
  new RegExp(`${EXP.today.pomodoros} 番茄数`).test(gT.text || '')
  && (EXP.today.minutes === 0 ? /暂无记录/.test(gT.text || '') : /专注分钟/.test(gT.text || ''))
  && gT.barRects === 0,   // 「今日」按 PS 口径就是当天环形，**没有柱子**
  {
    expect: `${EXP.today.pomodoros}/${EXP.today.minutes}`, barRects: gT.barRects,
    donutCircles: gT.donutCircles, donutPaths: gT.donutPaths,
    // ⚠️ 这两条断言原来是 `/暂无数据/` + `barRects>0`（那会儿"今日"是空柱状图）。
    //    补回下钻后「今日」改成"当天按任务环形"（PS 口径），所以断言跟着改。
  });
if (gY) C(`今年 ${EXP.year.pomodoros} 番茄 / ${EXP.year.minutes} 分 + 峰值 225 分 9月`,
  new RegExp(`${EXP.year.pomodoros} 番茄数`).test(gY.text || '') && /峰值 225 分 · 9月/.test(gY.text || ''),
  { expect: `${EXP.year.pomodoros}/${EXP.year.minutes}` });
if (gAb) C('关于页：只读已验证 + 不摊候选路径', /已写入探针验证/.test(gAb.text || '') && !/P1:ancestor-state/.test(gAb.text || ''), {});
if (gAb) C('关于页：诊断默认收起', !!(gAb.diagDetails && gAb.diagDetails.closed.open === false), gAb.diagDetails && gAb.diagDetails.closed);
// 图表元素还在
// ⚠️ 原来这条断言"柱 + 环同页出现"（挂在 period='all' 那一页上）—— **补回下钻后不再成立**：
//    照 PS 口径，「全部」这一层就是"各月柱"，当天/某天的**环形**只在下钻到某天（或「今日」）时才出现。
//    ⚠️ 后来又踩一次：我拿 `gW`（**近7天**）去验环形，而本周**没有任何任务会话**
//       → `taskSlices` 为空 → 按设计**不画环形卡**（`showDonut = slices.length > 0 || isDayView`）
//       → 断言红。**"没数据所以没环形"是对的，是断言选错了页面。**
//    所以改成：柱子看「全部」，环形看**确实有任务会话**的那一层（今年／本月任一即可）。
if (gA) C('统计页「全部」层是各月柱（有柱子）', gA.barRects > 0, { barRects: gA.barRects, mode: gA.period });
if (gY) C('统计页有任务环形（拿**有任务会话**的那一层验；柱与环本就分属不同层）',
  gY.donutCircles > 0 || gY.donutPaths > 0,
  { donutCircles: gY.donutCircles, donutPaths: gY.donutPaths, period: gY.period });
// 首屏不滚动（默认页签）
if (gR) C('首屏不滚动（默认页签 = 提醒）', gR.contentScroll && gR.contentScroll.overflows === false, gR.contentScroll);

// ---------- ② 错误态（坏 --db 应给错误卡，不是空态） ----------
const bad = runProbe('bcbad', 'probe-baddb.json', 'bc-bad.json', ['--db=_no_such_dir\\whalegirl.sqlite']);
const bR = ((bad.results || []).find((r) => r.name === '坏--db的提醒页') || {}).probe;
C('错误态：坏 --db → dbOk=false', !!bR && bR.dbOk === false, bR && { dbOk: bR.dbOk });
C('错误态：显示「数据库没连上」而不是「还没有提醒」', !!bR && /数据库没连上/.test(bR.text || '') && !/还没有提醒/.test(bR.text || ''), {});
C('错误态：把实际路径印出来', !!bR && /_no_such_dir/.test(bR.dbError || ''), bR && { dbError: bR.dbError });

// ---------- ③ 真库未被写 ----------
const shaAfter = sha256(REL);
const mtimeAfter = fs.statSync(REL).mtime.toISOString();
C('真库 SHA/mtime 前后一致', shaBefore === shaAfter && mtimeBefore === mtimeAfter, { shaBefore, shaAfter, mtimeBefore, mtimeAfter });

// ---------- 输出 ----------
const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 「B 加 C」落地回归 ==='];
for (const c of cases) lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.pass ? '' : '\n      ' + JSON.stringify(c.detail)}`);
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'bc-regression.json'), JSON.stringify({ cases, pass, total: cases.length, shaBefore, shaAfter }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'bc-regression.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

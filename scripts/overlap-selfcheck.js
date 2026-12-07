'use strict';
/* 几何重叠回归 —— **"各自位置都对"不等于"相互关系对"**
   ===========================================================================
   为什么必须有它：统计页「每日专注（分钟）」和「任务时间分配」两张卡**真的叠了 81px**，
   而既有回归**全绿** —— 因为那些审计只看元素计数与 clientHeight/scrollHeight，
   **天生看不见重叠**；而且所有实拍都在**单一窗口尺寸**（941×621）下做，
   "只在一种尺寸下拍 = 只在一种尺寸下验过"。

   本自检做两件事：
     ① **四页 × 多尺寸** 的包围盒两两相交检测（区分"包含"与"真重叠"，排除滚动裁切假象）
     ② **元测试**：人为注入一个重叠（把某张卡 margin-top 设成负值）→ 断言检测**报出来**；
        移除 → 断言归零。**否则"0 处重叠"无法区分「真的没重叠」和「检测没在工作」。**

   跑法：node scripts\overlap-selfcheck.js
   ⚠️ 测试一律 `--no-popup` + 副本库 + 独立 `--lock-suffix`；自己起的进程收尾。 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const COPY = path.join(ROOT, '_probe-overlap', 'state', 'whalegirl.sqlite');
const SUFFIX = '_test';

/** 要量的选择器：**同时包含容器与卡片** —— 只量叶子会看不到"容器塌陷导致兄弟互压"的根因。 */
const SELECTORS = [
  '.page-head', '.stats-head', '.period-row', '.summary-row', '.summary-cell',
  '.stats-cols', '.card', '.chart-card', '.checkin-card', '.stats-note',
  '.rem-list', '.rem-row', '.rem-toolbar',
  '.pomo-body', '.pomo-left', '.pomo-right', '.pomo-card',
  '.about-grid', '.about-card', '.info-row',
  '.diag', '.dbdiag', '.dbdiag-details',
  // ⚠️ 下钻视图新出现的元素（返回按钮、柱子热区、图例）也要纳入 ——
  //    用户明确要求"重叠检测要覆盖新出现的下钻视图，别只在默认视图上跑"。
  '.drill-back', '.chart-foot', '.legend', '.legend-item', '.card-head',
  // 番茄钟「新建任务 / 选择任务」这套新控件（要求 7：新控件也要过重叠检测）
  '.task-new', '.task-new-input', '.task-new-msg', '.task-pick-list',
  '.task-row.pick', '.pick-tick', '.pomo-hint',
];

const SIZES = ['720x520', '860x580', '941x621', '1280x745', '1600x1000'];
const TABS = ['reminders', 'pomodoro', 'stats', 'about'];

const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

function prepCopy() {
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  fs.copyFileSync(REAL, COPY);
}

/** 跑一次几何探针，返回结果（多步骤：一个尺寸里把所有页签都量了 —— 省去每次重启 Electron）。 */
function runGeom(size, injectCss, tag, extraSteps) {
  const specPath = path.join(EV, `probe-overlap-${tag}.json`);
  const outPath = path.join(EV, `overlap-${tag}.json`);
  const steps = TABS.map((tab) => ({ name: `${tab}@${size}`, tab, geomSelectors: SELECTORS }));
  if (extraSteps) steps.push(...extraSteps);
  if (injectCss) {
    // ⚠️ 注入必须挂在**每一个**步骤上。
    //    第一版我只挂在 `steps[0]`（reminders），而重叠只在**统计页**测得到
    //    → 注入根本没生效 → 元测试假绿（"注入后 0 处重叠"）。
    //    这正是"元测试自己静默没做事"的坑，所以现在逐步骤注入 + 断言里带注入确认回执。
    for (const st of steps) { st.js = injectCss; }
  }
  fs.writeFileSync(specPath, JSON.stringify({ steps }, null, 2), 'utf8');
  fs.rmSync(outPath, { force: true });
  spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
    '--app=.', `--role=overlap-${tag}`, `--probe=${path.relative(ROOT, specPath)}`,
    `--out=${path.relative(ROOT, outPath)}`, `--window-size=${size}`, `--delay=1600`,
    '--timeout-ms=150000', '--fresh', '--no-popup', '--no-takeover', `--lock-suffix=${SUFFIX}`],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'ignore' });
  try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { return null; }
}

function overlapsOf(json) {
  const all = [];
  for (const r of (json && json.results) || []) {
    const g = r.probe && r.probe.geom;
    if (!g) { all.push({ step: r.name, error: r.error || 'no geom' }); continue; }
    for (const o of g.overlaps) all.push({ step: r.name, ...o });
  }
  return all;
}

(async () => {
  prepCopy();
  const baseline = {};       // size → 真重叠数组
  for (const size of SIZES) {
    const j = runGeom(size, null, `base-${size.replace('x', '_')}`);
    const ov = overlapsOf(j);
    baseline[size] = ov;
    const errs = ov.filter((o) => o.error);
    C(`① ${size}：四个页签都取到几何（无探针错误）`, errs.length === 0, { errors: errs.slice(0, 3) });
    C(`① ${size}：**无真重叠**（互不包含的元素两两不相交）`, ov.length === 0, {
      overlapCount: ov.length,
      overlaps: ov.slice(0, 6),
    });
  }

  // ---- ④ 下钻视图的重叠检测（用户明确要求：别只在默认视图上跑）----
  // 用副本库现算"有数据的月/天"，驱动下钻动作（走 __probe 内部同一路径）。
  const db = new (require('node:sqlite').DatabaseSync)(COPY, { readOnly: true });
  const sessions = db.prepare(require('../stats').FOCUS_ROWS_SQL).all();
  db.close();
  const stats = require('../stats');
  const nowD = new Date();
  const a1 = stats.buildDrill(sessions, 'all', { now: nowD });
  const dMonth = (a1.bars.find((b) => b.clickable) || {}).key;
  const a2 = stats.buildDrill(sessions, 'all', { scopeMonth: dMonth, now: nowD });
  const dDay = (a2.bars.find((b) => b.clickable) || {}).key;

  const drillSteps = [
    // level2（某月各日，带「‹ 返回上一级」+ 柱子热区）在三个尺寸下都量
    ...['941x621', '860x580', '1280x745'].map((s2) => ({
      name: `drill-L2@${s2}`, tab: 'stats', period: 'all', geomSelectors: SELECTORS,
      drillActions: [{ click: dMonth }],
    })),
    // level3（某天按任务环形 + 返回按钮）
    ...['941x621', '860x580'].map((s2) => ({
      name: `drill-L3@${s2}`, tab: 'stats', period: 'all', geomSelectors: SELECTORS,
      drillActions: [{ click: dMonth }, { click: dDay }],
    })),
  ];
  const jDrill = runGeom('941x621', null, 'drill', drillSteps);
  const drillOv = overlapsOf(jDrill).filter((o) => !o.error);
  const drillStepsSeen = ((jDrill && jDrill.results) || []).filter((r) => /^drill-L[23]@/.test(r.name)).length;
  C('④ 下钻视图也取到了几何（L2 某月各日 / L3 某天环形，共 5 步）', drillStepsSeen === 5,
    { stepsSeen: drillStepsSeen });
  C('④ **下钻视图无真重叠**（含「‹ 返回上一级」按钮与柱子热区所在的排版）', drillOv.length === 0,
    { overlapCount: drillOv.length, overlaps: drillOv.slice(0, 6), month: dMonth, day: dDay });

  // ---- 元测试：注入重叠 → 必须报出来 ----
  // ⚠️ 两个坑（第一版都踩了）：
  //   ① 直接改元素 style 没用 —— `__setTab` 会**重新渲染整个内容区**，内联 style 被冲掉
  //      （实测注入后 `.stats-cols[1].top` 仍是 596.4，纹丝不动）；
  //   ② 用 `:nth-of-type` 容易选错元素而**静默不生效**。
  //   ⇒ 改成往 `<head>` 插一个 `<style>`（**能活过重渲染、且不依赖那一刻元素已存在**），
  //     并把**第一个 `.stats-cols` 自己**用负 margin 拉高 —— 不管它后面跟的是哪张卡
  //     （任务分配／打卡卡），都会制造出真重叠。
  //   ⚠️ 踩过的**三个**坑（每个都让元测试静默失效过）：
  //     ① `js` 步骤在**页面还没渲染出 `.stats-cols`** 时就跑了（`__setTab` 是 `__probe`
  //        才做的），于是 `document.querySelector('.stats-cols')` → null →
  //        抛 `parameter 1 is not of type 'Element'`，而 Electron 只报
  //        "Script failed to execute"（无堆栈）→ 我误判成"注入没生效"。
  //        ⇒ 用**纯 CSS 注入**（不碰元素）+ 自报 stepErr（见 main.js 的 js 包装）。
  //     ② **`:first-of-type` 匹配不到 `.stats-cols`** —— 它只对"同标签的第一个兄弟"生效，
  //        而 `.stats-cols` 不是父元素里的第一个 `<div>`（实测 `firstOfTypeMatches=0`，
  //        注入于是完全没生效）。⇒ 直接用 `.stats-cols`（统计页那一格里就它一个）。
  //     ③ 依赖兄弟顺序（`.stats-cols + .stats-cols`）在只有一张卡的周期里也会失效。
  const INJECT = `(() => {
    const old = document.getElementById('overlap-inject');
    if (old) old.remove();
    const s = document.createElement('style');
    s.id = 'overlap-inject';
    s.textContent = '.stats-cols{margin-bottom:-150px !important;}';
    document.head.appendChild(s);
    return 'injected-style';
  })()`;
  const jInj = runGeom('941x621', INJECT, 'inject');
  const ovInj = overlapsOf(jInj).filter((o) => !o.error);
  // 注入回执：证明注入**真的执行了**（否则"没报重叠"分不清是没注入还是没检测）
  const injectReceipt = (() => {
    const r = ((jInj && jInj.results) || []).find((x) => x.js);
    return r ? String(r.js).slice(0, 80) : null;
  })();
  C('② 元测试：注入重叠（第二张统计卡 margin-top = -120px）→ **检测必须报出来**',
    ovInj.length > 0, {
      overlapCount: ovInj.length, overlaps: ovInj.slice(0, 6), injectedVia: injectReceipt,
    });

  // ---- 移除注入 → 归零（同尺寸对照，证明是注入造成的） ----
  const jClean = runGeom('941x621', null, 'clean');
  const ovClean = overlapsOf(jClean).filter((o) => !o.error);
  C('② 元测试对照：移除注入后同尺寸**归零**（证明重叠确实是注入造成的，不是环境噪声）',
    ovClean.length === 0, { overlapCount: ovClean.length, overlaps: ovClean.slice(0, 4) });

  // ---- 明细落盘，便于"哪两个元素、重叠多少 px" ----
  const pass = cases.filter((c) => c.pass).length;
  const lines = ['=== 几何重叠回归（四页 × 五尺寸 + 元测试）==='];
  for (const c of cases) {
    lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
  }
  lines.push('', '── 各尺寸真重叠明细 ──');
  for (const size of SIZES) {
    const ov = baseline[size].filter((o) => !o.error);
    lines.push(`${size}: ${ov.length ? ov.map((o) => `${o.a}×${o.b}(${o.ovY}px)`).join('; ') : '无'}`);
  }
  lines.push('', '── 元测试 ──');
  lines.push(`注入后真重叠 ${ovInj.length} 处：${ovInj.map((o) => `${o.a}×${o.b}(上${o.ovY}px)`).join('; ') || '无'}`);
  lines.push(`移除后真重叠 ${ovClean.length} 处`);
  lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);

  fs.mkdirSync(EV, { recursive: true });
  fs.writeFileSync(path.join(EV, 'overlap-selfcheck.json'),
    JSON.stringify({ cases, baseline, injected: ovInj, cleaned: ovClean, pass, total: cases.length }, null, 2), 'utf8');
  fs.writeFileSync(path.join(EV, 'overlap-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = pass === cases.length ? 0 : 1;
})();

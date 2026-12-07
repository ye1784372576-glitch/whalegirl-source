'use strict';
/* 全屏（F11 / 标题栏按钮 / Esc）+ 大屏内容自适应 自检
   跑法：node scripts\fullscreen-selfcheck.js

   为什么要这些断言（用户给的口径）：
    ① **别断言"我调用了 setFullScreen"** —— 要用 `getBounds()` 的**实际矩形**跟屏幕矩形对拍；
    ② 必须能**证明进得去、也出得来**（无边框窗口没有系统按钮，出口被布局吃掉就会困住用户）；
    ③ 退出后要回到**进入前实测的那个矩形**；
    ④ 大屏下**内容要真的用起宽度**（图表画布/环形变大），且**不出现横向滚动条**。

   ⚠️ 一切走 `scripts\run-electron.js`；`--no-popup` + 副本库 + 独立 `--lock-suffix`；
      自己起的进程收尾；**不动 `app\`**。 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const COPY = path.join(ROOT, '_probe-fs', 'state', 'whalegirl.sqlite');
const SUFFIX = '_fs';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

/** 大屏要看的几何：内容区宽度 + 图表画布 + 环形 + 侧栏 + 页面外壳 */
const SEL = ['#content', '#content-wrap', '.sidebar', '.stats-cols', '.card',
  '.chart-area', '.donut-area', '.rem-list', '.pomo-body', '.pomo-left .card',
  '.about-grid', '.page-head', '.ring-wrap'];

const WAIT = '(async()=>{for(let i=0;i<10;i++)await new Promise(r=>requestAnimationFrame(r));await new Promise(r=>setTimeout(r,420));return "waited";})()';
const CLICK_FS = "(function(){const b=document.getElementById('btn-fullscreen');if(!b)return 'NO_BUTTON';b.click();return 'clicked';})()";
const ESC_FS = "(function(){window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'esc';})()";
const F11_FS = "(function(){window.dispatchEvent(new KeyboardEvent('keydown',{key:'F11',bubbles:true}));return 'f11';})()";

/**
 * **判"是否全屏"的口径**：看**实际矩形有没有盖住显示器**，不看 `isFullScreen()` 那个布尔。
 * 为什么这样定（实测过的坑）：本窗口是 `frame:false` + `transparent:true`，在 Windows 上
 * **运行期** `setFullScreen(true)` 会让 `getBounds()` 真的变成显示器大小（1708×1068），
 * 但 `isFullScreen()` 一直回 `false` —— 那个标志位在这套窗口配置下**不反映事实**。
 * 用户要的是"窗口铺满屏幕、内容撑开"，那就量这个；拿一个会说谎的布尔当判据才是错的。
 * （启动时用构造参数 `fullscreen: true` 那条路，标志位与矩形是一致的。）
 */
function coversDisplay(bounds, disp, tol = 3) {
  if (!bounds || !disp) return false;
  return Math.abs(bounds.x - disp.x) <= tol && Math.abs(bounds.y - disp.y) <= tol
    && Math.abs(bounds.width - disp.width) <= tol && Math.abs(bounds.height - disp.height) <= tol;
}
/** 判"回窗口态"：矩形明显小于显示器（而不是要求等于某个具体数） */
function isWindowed(bounds, disp) {
  if (!bounds || !disp) return false;
  return bounds.width < disp.width - 20 || bounds.height < disp.height - 20;
}

function runProbe(tag, steps, args) {
  const specPath = path.join(EV, `probe-fs-${tag}.json`);
  const outPath = path.join(EV, `fs-${tag}.json`);
  fs.writeFileSync(specPath, JSON.stringify({ steps }, null, 1), 'utf8');
  fs.rmSync(outPath, { force: true });
  spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
    '--app=.', `--role=fs${tag}`, `--probe=${path.relative(ROOT, specPath)}`, `--out=${path.relative(ROOT, outPath)}`,
    '--delay=1700', '--timeout-ms=220000', '--fresh', '--no-popup', '--no-takeover',
    `--lock-suffix=${SUFFIX}`, ...(args || [])],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'ignore' });
  try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { return null; }
}

/** 从一次探针结果里取某一步的 probe */
const stepOf = (j, name) => ((j && j.results) || []).find((r) => r.name === name) || {};

/** 把几何 items 变成 { sel: item }（同名多个只取第一个） */
function geoMap(p) {
  const out = {};
  for (const it of ((p && p.geom && p.geom.items) || [])) {
    const base = String(it.sel).replace(/\[\d+\]$/, '');
    if (!(base in out)) out[base] = it;
  }
  return out;
}

function main() {
  fs.mkdirSync(EV, { recursive: true });
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  fs.copyFileSync(DB, COPY);

  // ================= ① 进出全屏（用**标题栏那颗按钮**，就是用户走的路）=================
  // 顺序：小窗测基线矩形 → F11 进全屏 → 点"退出全屏"按钮 → F11 再进 → Esc 退 → 再进 → 按钮退
  const stepsA = [
    { name: 'A1 小窗基线（记下进入前矩形）', tab: 'stats', period: 'all', geomSelectors: SEL },
    { name: 'A2 按 F11 → 全屏', tab: 'stats', period: 'all', geomSelectors: SEL, js: F11_FS },
    { name: 'A3 等布局', tab: 'stats', period: 'all', geomSelectors: SEL, js: WAIT },
    { name: 'A4 点标题栏「退出全屏」按钮 → 回窗口态', tab: 'stats', period: 'all', geomSelectors: SEL, js: CLICK_FS },
    { name: 'A5 等布局', tab: 'stats', period: 'all', geomSelectors: SEL, js: WAIT },
    { name: 'A6 再按 F11 进全屏', tab: 'stats', period: 'all', geomSelectors: SEL, js: F11_FS },
    { name: 'A7 按 Esc → 退全屏', tab: 'stats', period: 'all', geomSelectors: SEL, js: ESC_FS },
    { name: 'A8 等布局', tab: 'stats', period: 'all', geomSelectors: SEL, js: WAIT },
  ];
  const jA = runProbe('ab', stepsA, ['--window-size=940x620', '--visible']);
  if (!jA) { C('A0 进出全屏探针能跑出结果', false, { hint: 'run-electron 没产出结果文件' }); return; }

  const A = (n) => stepOf(jA, n).probe || {};
  const fs1 = A('A1 小窗基线（记下进入前矩形）').fsState || {};
  const fs2 = A('A2 按 F11 → 全屏').fsState || {};
  const g3 = geoMap(A('A3 等布局'));
  const fs3 = A('A3 等布局').fsState || {};
  const fs4 = A('A4 点标题栏「退出全屏」按钮 → 回窗口态').fsState || {};
  const fs6 = A('A6 再按 F11 进全屏').fsState || {};
  const fs7 = A('A7 按 Esc → 退全屏').fsState || {};
  const fs8 = A('A8 等布局').fsState || {};

  const disp = fs3.display ? fs3.display.bounds : (fs2.display ? fs2.display.bounds : null);
  const pre = fs1.bounds;   // 进入前实测矩形

  C('① 进入前是窗口态（基线，且记下进入前的矩形）',
    !!pre && disp !== null && isWindowed(pre, disp), { bounds: pre, display: disp });

  // ⚠️ 断言的是**实际窗口矩形盖住显示器**，不是 `isFullScreen()` 那个（会说谎的）布尔
  C('① F11 → 实际窗口矩形 == 显示器矩形（拿 getBounds 对拍，不看"有没有调用 API"）',
    coversDisplay(fs2.bounds || fs3.bounds, disp),
    { windowRect: fs2.bounds, windowRectSettled: fs3.bounds, displayRect: disp, flagIsFullScreen: fs2.fullscreen });

  C('① 全屏后**仍能看见并点到"退出全屏"**（无边框窗口不困住用户的首要保证）',
    fs3.backBtnInDom === true && fs3.backBtnVisible === true
    && /退出全屏/.test(String(fs3.backBtnTitle || '')) && fs3.exitIconHidden === false && fs3.enterIconHidden === true,
    { inDom: fs3.backBtnInDom, visible: fs3.backBtnVisible, title: fs3.backBtnTitle,
      exitIconHidden: fs3.exitIconHidden, enterIconHidden: fs3.enterIconHidden });

  C('① 点「退出全屏」→ 回到**进入前那个矩形**（逐项对拍，容差 2px）',
    !!fs4.bounds && !!pre
    && Math.abs(fs4.bounds.width - pre.width) <= 2 && Math.abs(fs4.bounds.height - pre.height) <= 2
    && Math.abs(fs4.bounds.x - pre.x) <= 2 && Math.abs(fs4.bounds.y - pre.y) <= 2,
    { after: fs4.bounds, before: pre });

  C('① F11 再进一次仍然铺满（可反复进出）', coversDisplay(fs6.bounds, disp),
    { bounds: fs6.bounds, display: disp });

  C('① Esc 也能退出全屏（第二条退路）',
    !!fs8.bounds && !!disp && isWindowed(fs8.bounds, disp),
    { afterEsc: fs7.bounds, settled: fs8.bounds, display: disp });

  // ================= ② 大屏内容自适应 =================
  // 用 `--fullscreen` 启动（**真全屏窗口**），并在 940x620 下取同一批几何做对照
  const stepsB = [
    { name: 'B1 小窗(940x620)', tab: 'stats', period: 'all', geomSelectors: SEL },
    { name: 'B2 小窗-提醒页', tab: 'reminders', geomSelectors: SEL },
    { name: 'B3 小窗-番茄钟', tab: 'pomodoro', geomSelectors: SEL },
    { name: 'B4 小窗-关于', tab: 'about', geomSelectors: SEL },
  ];
  const jSmall = runProbe('small', stepsB, ['--window-size=940x620']);

  const stepsC = [
    { name: 'C0 全屏-提醒页', tab: 'reminders', geomSelectors: SEL },
    { name: 'C1 全屏-统计页', tab: 'stats', period: 'all', geomSelectors: SEL },
    { name: 'C2 全屏-番茄钟', tab: 'pomodoro', geomSelectors: SEL },
    { name: 'C3 全屏-关于', tab: 'about', geomSelectors: SEL },
  ];
  const jFull = runProbe('full', stepsC, ['--fullscreen']);

  if (!jSmall || !jFull) {
    C('② 小窗/全屏两组探针都要跑出结果', false, { small: !!jSmall, full: !!jFull });
  } else {
    const sS = geoMap(stepOf(jSmall, 'B1 小窗(940x620)').probe);
    const sF = geoMap(stepOf(jFull, 'C1 全屏-统计页').probe);
    const fsFull = (stepOf(jFull, 'C0 全屏-提醒页').probe || {}).fsState || {};
    const dispF = fsFull.display ? fsFull.display.bounds : null;

    C('② `--fullscreen` 启动时真的铺满显示器（实际矩形 == 显示器矩形）',
      coversDisplay(fsFull.bounds, dispF),
      { windowRect: fsFull.bounds, displayRect: dispF, flagIsFullScreen: fsFull.fullscreen });

    const wS = (sS['#content'] || {}).w || 0;
    const wF = (sF['#content'] || {}).w || 0;
    const chartS = (sS['.chart-area'] || {}).h || 0;
    const chartF = (sF['.chart-area'] || {}).h || 0;
    const donutS = (sS['.donut-area'] || {}).w || 0;
    const donutF = (sF['.donut-area'] || {}).w || 0;
    const sidebarS = (sS['.sidebar'] || {}).w || 0;
    const sidebarF = (sF['.sidebar'] || {}).w || 0;

    C('② 内容区宽度随窗口增长（大屏真的用起宽度，不是固定限宽留白）',
      wF > wS * 1.5,
      { small: wS, full: wF, ratio: +(wF / Math.max(wS, 1)).toFixed(2) });

    C('② 统计页柱图画布在**高度**上也变大（大屏上不再是一条细带）',
      chartF > chartS,
      { chartHeightSmall: chartS, chartHeightFull: chartF });

    C('② 环形图随大屏放大（"图表占更大画布"的延续）',
      donutF > donutS * 1.2,
      { donutSmall: donutS, donutFull: donutF });

    C('② 侧栏宽度按档位放大（不是"只有中缝变长"）',
      sidebarF > sidebarS,
      { sidebarSmall: sidebarS, sidebarFull: sidebarF });

    // 四页在全屏下都不重叠 + 都不出现横向滚动条
    for (const nm of ['C0 全屏-提醒页', 'C1 全屏-统计页', 'C2 全屏-番茄钟', 'C3 全屏-关于']) {
      const p = stepOf(jFull, nm).probe || {};
      const g = p.geom || {};
      const ov = (g.overlaps || []);
      C(`② ${nm}：全屏下无真重叠`, ov.length === 0, { overlaps: ov.slice(0, 5) });
      const hs = p.contentScroll || null;
      const hasH = (hs && hs.overflowsX === true)
        || ((p.docOverflowsX || {}).overflowsX === true);
      C(`② ${nm}：全屏下不出现横向滚动条`, !hasH,
        { contentScroll: hs, doc: p.docOverflowsX || null });
    }
  }
}

console.log('=== 全屏 + 大屏自适应 自检 ===');
try { main(); } catch (e) { C('未捕获异常', false, { error: String(e && e.stack || e) }); }

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 全屏（F11 / 按钮 / Esc）+ 大屏内容自适应 自检 ==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'fullscreen-selfcheck.json'),
  JSON.stringify({ cases, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'fullscreen-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

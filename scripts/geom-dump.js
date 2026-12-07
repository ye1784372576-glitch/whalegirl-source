'use strict';
/* 几何重叠探针 —— 从渲染层 dump 指定元素的实际 getBoundingClientRect 并算两两相交。
   ⚠️ 为什么需要它：**"各自位置都对"不等于"相互关系对"**。
      中心/尺寸类审计（clientHeight/scrollHeight、元素计数）天生看不见重叠 ——
      这正是本轮统计页两张卡叠在一起却没被回归抓到的原因。

   用法（经启动器）：
     node scripts\run-electron.js --app=. --tab=stats --probe=_evidence\probe-geom.json \
        --out=_evidence\geom-stats.json --window-size=941x621 --no-popup --no-takeover \
        --lock-suffix=_probe --delay=1600

   探针 spec 每步可带：
     `geomSelectors`: 要量的选择器数组（缺省量页面主卡片）
     `name`: 步骤名
   结果里 `geom` = { viewport, items:[{sel,top,bottom,left,right,w,h}], overlaps:[...] }
*/
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const OUTDIR = path.join(ROOT, '_evidence');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 默认要量的元素：四个页签各自的主容器与卡片（尽量用稳定的 class/结构）。
 *  ⚠️ 这里刻意**同时**放入「容器」与「卡片」（如 `.stats-cols` 与 `.card`）——
 *     只量叶子元素会看不到"容器塌陷导致兄弟互相压"这类根因。 */
const DEFAULT_SELECTORS = [
  '#content', '.content',
  '.page-head', '.stats-head',
  '.summary-row', '.summary-cell',
  '.period-row',
  '.stats-cols', '.card', '.chart-card', '.checkin-card',
  '.rem-list', '.rem-row',
  '.pomo-body', '.pomo-left', '.pomo-right',
  '.stats-note', '.card-head', '.chart-area', '.donut-wrap',
];

const SIZE = process.argv[2] || '941x621';
const TAB = process.argv[3] || 'stats';
const ROLE = `geom-${TAB}-${SIZE.replace('x', '_')}`;
const OUT = path.join(OUTDIR, `geom-${TAB}-${SIZE.replace('x', '_')}.json`);
const SPEC = path.join(OUTDIR, `probe-geom-${TAB}.json`);

fs.mkdirSync(OUTDIR, { recursive: true });
fs.writeFileSync(SPEC, JSON.stringify({
  steps: [{ name: `${TAB}@${SIZE}`, tab: TAB, geomSelectors: DEFAULT_SELECTORS }],
}, null, 2), 'utf8');
fs.rmSync(OUT, { force: true });

spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
  '--app=.', `--role=${ROLE}`, `--probe=${path.relative(ROOT, SPEC)}`, `--out=${path.relative(ROOT, OUT)}`,
  '--window-size=' + SIZE, '--delay=1600', '--timeout-ms=120000',
  '--fresh', '--no-popup', '--no-takeover', '--lock-suffix=_probe'],
{ cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'ignore' });

let j = null;
try { j = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) {
  console.log(`[${SIZE} ${TAB}] 读不到结果：${e.message}`);
  process.exit(1);
}
const p = j.results && j.results[0] && j.results[0].probe;
if (!p || !p.geom) {
  console.log(`[${SIZE} ${TAB}] 探针没返回 geom：`, JSON.stringify(j.results && j.results[0] && j.results[0].error));
  process.exit(1);
}
console.log(`=== ${TAB} @ ${SIZE}  viewport=${p.geom.viewport.w}×${p.geom.viewport.h} ===`);
for (const it of p.geom.items) {
  console.log(`  ${String(it.sel).padEnd(16)} top=${String(it.top).padStart(7)} bottom=${String(it.bottom).padStart(7)} left=${String(it.left).padStart(6)} right=${String(it.right).padStart(6)} w=${String(it.w).padStart(5)} h=${String(it.h).padStart(5)}`);
}
if (p.geom.overlaps.length) {
  console.log(`  ❌ 真重叠（互不包含却相交）${p.geom.overlaps.length} 处：`);
  for (const o of p.geom.overlaps) console.log(`     ${o.a} × ${o.b}  → 垂直 ${o.ovY}px / 水平 ${o.ovX}px`);
} else {
  console.log('  ✓ 无真重叠（互不包含的元素两两不相交）');
}
if (p.geom.containments && p.geom.containments.length) {
  console.log(`  （另有 ${p.geom.containments.length} 处包含关系，属正常：元素套在自己祖先里）`);
}
if (p.geom.debug) {
  console.log('  ── 容器计算样式（找"容器不随内容长高"）──');
  for (const d of p.geom.debug) {
    console.log(`     ${d.sel.padEnd(18)} flex=${String(d.flex).padEnd(14)} minH=${String(d.minHeight).padEnd(8)} height=${String(d.height).padEnd(9)} scrollH=${d.scrollH} clientH=${d.clientH} overflow=${d.overflow}`);
  }
}

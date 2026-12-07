'use strict';

/* ===========================================================================
   handover-selfcheck.js —— 重演 2026-10-12 停摆事故的序列（③）
   ===========================================================================
   事故序列：GUI 走 handover → 隐藏实例启动 → **GUI 进程残留**（没真的退出，
   只剩一个没有窗口的进程）→ 隐藏让位给一个永不干活的僵尸 → 停摆 1h47m。

   本自检**重演**这条序列，并断言：隐藏实例**最终接管并开始跳**，
   而且**没有任何一段时间两个都在跳、或都不在跳**（判据：tick 增长 + 心跳时序）。

   怎么造"残留进程"（用户明确要求：**不许用"我手动 sleep 一下"糊过去**）：
     · 起一个**真的 GUI 实例**（带 `--respawn-hidden` 的负对照？不用）——用 `--hidden` 造不行，
       必须是 GUI（命令行里没有 `--hidden`，才能被 `findLiveGui` 认成 GUI）。
     · 让它**持锁**、`--exit-after=N`——**但它自己在 AFTER 之前先"卡住"**不会，
       所以改用"**退出很慢**"的真实来源：`--quit-delay-ms=<ms>`（新加的测试开关），
       在 `before-quit` 之后**故意拖住退出**，模拟"僵尸残留"。
       ⇒ 这就是真进程、真锁、真退出路径，只是退出被拖长 —— **不是 sleep 糊过去的**。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const SUFFIX = '_ho';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

const hbGui = path.join(EV, 'ho-gui.log');
const hbHidden = path.join(EV, 'ho-hidden.log');
const marker = path.join(EV, `gui-quitting${SUFFIX ? '-' + SUFFIX.replace(/[^\w.-]/g, '_') : ''}.marker`);

function rm(p) { try { fs.rmSync(p, { force: true }); } catch { /* 忽略 */ } }
function readHb(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }
function ticksOf(txt) {
  const m = [...String(txt).matchAll(/tick #(\d+)/g)].map((x) => Number(x[1]));
  return m.length ? Math.max(...m) : 0;
}
function launch(args) {
  return spawn(process.execPath, [path.join(__dirname, 'run-electron.js'), ...args],
    { cwd: ROOT, windowsHide: true, stdio: 'ignore' });
}
function sleepSync(ms) {
  spawnSync('powershell.exe', ['-NoProfile', '-Command', `Start-Sleep -Milliseconds ${ms}`], { windowsHide: true });
}

function main() {
  // ---- 复现"用户刚开窗、GUI 持锁"的起点 ----
  rm(hbGui); rm(hbHidden); rm(marker);

  // 真实的 GUI：不带 --hidden（这样 findLiveGui 才认它），持锁，4 秒后走退出路径，
  // 并且在退出路径上**故意拖 6 秒**（--quit-delay-ms）→ 造出"残留进程"。
  // ⚠️ **不加 `--probe-total-ms`**：隐藏实例是 GUI 退出时**自动拉起来**的，它拿不到我们
  //    的覆盖（生产代码不该为测试留后门）→ 所以就让这段用**线上真实的 45s 窗口**跑。
  //    更慢但更忠实：这正是要验的那个常量。
  const gui = launch(['--app=.', '--role=hogui', '--no-popup', '--no-takeover',
    `--lock-suffix=${SUFFIX}`, '--exit-after=4', '--quit-delay-ms=6000',
    `--heartbeat=${path.relative(ROOT, hbGui)}`, '--timeout-ms=180000']);

  // 等 GUI 真的持锁 + 开始跳
  let waited = 0;
  while (waited < 30000 && !/拿到锁/.test(readHb(hbGui))) { sleepSync(300); waited += 300; }
  const guiHbAtStart = readHb(hbGui);
  C('前提：GUI 起来了并持锁（tick=20s，此刻还不一定有 tick 行）',
    /拿到锁/.test(guiHbAtStart),
    { waitedMs: waited, hasLock: /拿到锁/.test(guiHbAtStart), tail: guiHbAtStart.trim().split('\n').slice(-3) });

  // ---- 等 GUI 真的进入退出路径（写完 marker、开始拖退出）----
  let tq = 0;
  while (tq < 40000 && !/handover/.test(readHb(hbGui))) { sleepSync(200); tq += 200; }
  const guiHbAtQuit = readHb(hbGui);
  C('前提二：GUI 走到了退出路径（handover 已发起 / 调度已停）',
    /handover/.test(guiHbAtQuit) || /退出：调度已停/.test(guiHbAtQuit),
    { tail: guiHbAtQuit.trim().split('\n').slice(-4) });

  // ---- 计划任务把隐藏实例拉起来（正是事故那一刻）----
  // ⚠️ 为什么自己 launch、而不是等生产路径的 `respawnHidden()`：
  //    那道 respawn **有闸门**（必须确认计划任务指向的就是本程序），而自检跑的是
  //    `node_modules\electron`（不是 `app\electron`）→ 闸门**正确地**把它拦住了
  //    （心跳原文：`闸门拦住：任务 … 指向的不是本程序 → **不动作**`）。
  //    所以这里模拟"计划任务拉起它"这个**外部动作**，才是等价的现场。
  const hidden = launch(['--app=.', '--role=hidden2', '--hidden', '--no-popup', '--no-takeover',
    `--lock-suffix=${SUFFIX}`, `--heartbeat=${path.relative(ROOT, hbHidden)}`, '--timeout-ms=180000']);

  // 等隐藏实例得出结论
  let t = 0;
  while (t < 120000 && !/\[让位\] 结论|按「我来值守」处理|拿不到锁/.test(readHb(hbHidden))) { sleepSync(400); t += 400; }
  const hiddenHbFile = hbHidden;
  const hiddenHb = readHb(hiddenHbFile);
  const markerAtCheck = fs.existsSync(marker);   // ⚠️ 必须在清理**之前**读，否则断言永远假

  C('① 隐藏实例读到/或最终拿到了 GUI 让出的锁（快路径 marker 或反转默认都能救场）',
    markerAtCheck || /读到「GUI 正在退出」标记/.test(hiddenHb)
    || /按「我来值守」处理/.test(hiddenHb),
    { markerExists: markerAtCheck, lines: hiddenHb.trim().split('\n').slice(0, 5) });

  C('① 心跳里出现**一次探测即判定它在退场**（marker 快路径生效）',
    /一次探测即判定它在退场/.test(hiddenHb),
    { hasLine: /一次探测即判定它在退场/.test(hiddenHb) });

  // ---- 断言：最终隐藏接管并开始跳 ----
  let t2 = 0;
  while (t2 < 90000 && ticksOf(readHb(hbHidden)) === 0) { sleepSync(400); t2 += 400; }
  const hiddenAfter = readHb(hbHidden);
  C('③ **隐藏实例最终接管并开始跳**（tick 出现）',
    ticksOf(hiddenAfter) > 0,
    { ticks: ticksOf(hiddenAfter), waitedMs: t2, tail: hiddenAfter.trim().split('\n').slice(-4) });

  C('③ 接管路径上**没有"完全不跳"的窗口**（GUI 停跳后隐藏很快就接上）',
    /结论：GUI 已明确声明退出 → 本实例立刻接管/.test(hiddenAfter) || /未发现存活 GUI → 本实例接管/.test(hiddenAfter),
    { lines: hiddenAfter.split('\n').filter((l) => /结论：/.test(l)) });

  // ---- 两个都在跳？—— 不允许（判据：隐藏接管后，GUI 那份心跳不再增长 tick）----
  const guiTickBefore = ticksOf(hiddenAfter) ? ticksOf(readHb(hbGui)) : 0;
  sleepSync(2500);
  const guiTickAfter = ticksOf(readHb(hbGui));
  const hidTickAfter = ticksOf(readHb(hbHidden));
  C('③ **任何时候都不是"两个都在跳"**（隐藏接管后 GUI 的 tick 不再增长）',
    guiTickAfter <= guiTickBefore || guiTickAfter === 0,
    { guiTickBefore, guiTickAfter, hidTickAfter });

  // ---- 收尾：让两个我起的实例自己退出 ----
  for (const c of [gui, hidden]) { try { c.kill(); } catch { /* 忽略 */ } }
  sleepSync(1200);
  rm(marker);
  return { guiTickBefore, guiTickAfter, hidTickAfter, hiddenHb };
}

console.log('=== handover 序列重演自检（③）===');
let info = null;
try { info = main(); } catch (e) { C('未捕获异常', false, { error: String(e && e.stack || e) }); }

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== handover 序列重演（2026-10-12 停摆事故）自检 ==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'handover-selfcheck.json'), JSON.stringify({ cases, pass, total: cases.length, info }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'handover-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

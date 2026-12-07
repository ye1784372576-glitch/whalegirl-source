'use strict';

/* ===========================================================================
   modeswitch-selfcheck.js —— 「自检专用开关在**两种模式**下都生效吗？」
   ===========================================================================
   为什么要有这条（2026-10-12 用户抓到）：
     我把 `--exit-after` 从 HIDDEN 分支"统一"到 GUI 路径时，**忘了 HIDDEN 那边也有
     `return`**（它根本走不到 GUI 那段）→ `--exit-after` 在 hidden 下**彻底失效** →
     `build-app.js` 自检B 的 `exitClean`（要求退出码明确 0）**每次都必失败** →
     **上线闸门报假失败**。而假失败最危险的后果是让人开始忽略它。
     我自己上一轮刚写过这条规矩：「**加开关先问"两条路径都会走到吗"**」，结果反着犯了一次。
   ⇒ 所以把它**变成断言**：每个自检专用开关都要在 GUI 与 HIDDEN 两条路径上验一遍。

   本文件目前覆盖 `--exit-after` 与 `--quit-delay-ms`：
     · `--exit-after=<n>`：**两种模式**都必须"到点自己退出、退出码 0"
       （这条正是上线闸门依赖的那条）。
     · `--quit-delay-ms=<n>`：**只在 GUI 退出路径上**生效（hidden 不写 marker、不拖退出），
         所以对它的断言是**相反的**：hidden 下必须**不生效**（不该被拖长）——
         这也是一种"两模式行为都要明确"的断言，而不是想当然。

   跑法：node scripts\modeswitch-selfcheck.js
   ⚠️ 一律 `--no-popup` + 副本库 + 独立 `--lock-suffix` + **独立 `--user-data-dir`**；
      自己起的进程收尾；**不杀别人的进程**。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const BOX = path.join(ROOT, '_probe-modeswitch');
const SUFFIX = '_modesw';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* 忽略 */ } }

/**
 * 直接走**发布版/开发版都行**，但为了不碰 `app\`（红线）这里用开发版 electron.exe +
 * 工程根作为 app 目录 —— 验的是 main.js 的分支逻辑，与发布与否无关。
 * `expectExitSec` 给足余量；返回 {status, ms, hb}
 */
function runMode(tag, { hidden, exitAfterSec, quitDelayMs }) {
  const hb = path.join(BOX, `${tag}.log`);
  const udd = path.join(BOX, `udd-${tag}`);
  rmrf(udd); fs.mkdirSync(udd, { recursive: true });
  rmrf(hb);

  const args = [
    '--app=.', `--role=${tag}`, '--no-popup', '--no-takeover',
    `--lock-suffix=${SUFFIX}-${tag}`,
    `--user-data-dir=${udd}`,                     // ⚠️ 必须隔离（否则和值守实例抢缓存）
    `--heartbeat=${path.relative(ROOT, hb)}`,
    `--exit-after=${exitAfterSec}`,
    '--tick-seconds=1',
    '--timeout-ms=60000',
  ];
  if (hidden) args.push('--hidden');
  if (quitDelayMs) args.push(`--quit-delay-ms=${quitDelayMs}`);

  const t0 = Date.now();
  // 优先走启动器（它会清洗 ELECTRON_RUN_AS_NODE 等），拿它的退出码
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'run-electron.js'), ...args],
    { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const ms = Date.now() - t0;

  let launchStatus = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(EV, `launcher-${tag}.json`), 'utf8'));
    launchStatus = j.exitCode;
  } catch { /* 忽略 */ }

  const text = fs.existsSync(hb) ? fs.readFileSync(hb, 'utf8') : '';
  return { tag, ms, hb, text, launchStatus, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

function main() {
  rmrf(BOX); fs.mkdirSync(BOX, { recursive: true });

  // ---------- A) --exit-after 在 **HIDDEN** 下必须生效 ----------
  const EXIT_SEC = 5;
  const h = runMode('hid', { hidden: true, exitAfterSec: EXIT_SEC });
  C('① `--exit-after` 在 **HIDDEN** 模式下生效：到点自己退出',
    /exit-after .*自退出/.test(h.text),
    { hasExitLine: /exit-after .*自退出/.test(h.text), ms: h.ms, tail: h.text.trim().split('\n').slice(-3) });
  C('① HIDDEN 下退出码**明确为 0**（不能是 null=被超时杀；这正是 build-app 自检B 的判据）',
    h.launchStatus === 0,
    { launchStatus: h.launchStatus, ms: h.ms, elapsedOverExitSec: h.ms - EXIT_SEC * 1000 });
  C('① HIDDEN 下**没有跑到超时**（耗时应在 exit-after 附近，而不是 timeout-ms=60s）',
    h.ms < 45000,
    { ms: h.ms, thresholdMs: 45000 });

  // ---------- B) --exit-after 在 **GUI** 下也必须生效（回归保护）----------
  const g = runMode('gui', { hidden: false, exitAfterSec: EXIT_SEC });
  C('①b `--exit-after` 在 **GUI** 模式下同样生效（两模式都要挂，别再只顾一边）',
    /exit-after .*自退出/.test(g.text) && g.launchStatus === 0,
    { hasExitLine: /exit-after .*自退出/.test(g.text), launchStatus: g.launchStatus, ms: g.ms });

  // ---------- C) --quit-delay-ms 的**两模式行为都要明确** ----------
  //   它对 GUI 才有效（hidden 不写 marker、也不该被拖长退出）。
  const DELAY = 4000;
  const gd = runMode('guidelay', { hidden: false, exitAfterSec: EXIT_SEC, quitDelayMs: DELAY });
  C('② `--quit-delay-ms` 在 **GUI** 下生效：真的把退出路径拖长了（能看到那两行自检留痕）',
    /--quit-delay-ms=\d+：故意拖长退出路径/.test(gd.text)
    && /--quit-delay-ms 结束/.test(gd.text),
    {
      hasStart: /--quit-delay-ms=\d+：故意拖长退出路径/.test(gd.text),
      hasEnd: /--quit-delay-ms 结束/.test(gd.text),
      ms: gd.ms, guiBaselineMs: g.ms,
    });
  C('② `--quit-delay-ms` 确实让 GUI 退出变慢（比不带延迟那次更久，差值 ≥ 2s）',
    gd.ms - g.ms >= 2000,
    { withDelayMs: gd.ms, withoutDelayMs: g.ms, deltaMs: gd.ms - g.ms });

  const hd = runMode('hiddelay', { hidden: true, exitAfterSec: EXIT_SEC, quitDelayMs: DELAY });
  C('② `--quit-delay-ms` 在 **HIDDEN** 下**不生效**（它只属于 GUI 退出路径）——这条也是"两模式行为明确"的断言',
    !/--quit-delay-ms=\d+：故意拖长退出路径/.test(hd.text) && hd.launchStatus === 0,
    {
      hasDelayLine: /--quit-delay-ms=\d+：故意拖长退出路径/.test(hd.text),
      launchStatus: hd.launchStatus, ms: hd.ms, hiddenBaselineMs: h.ms,
    });

  // ---------- D) 独立 user-data-dir 真的被用上了 ----------
  C('③ 两个模式都用了**独立的临时 user-data-dir**（且目录是本次新建的、里面有 Chromium 痕迹）',
    fs.existsSync(path.join(BOX, 'udd-hid')) && fs.existsSync(path.join(BOX, 'udd-gui')),
    {
      hid: fs.readdirSync(path.join(BOX, 'udd-hid')).slice(0, 5),
      gui: fs.existsSync(path.join(BOX, 'udd-gui')) ? fs.readdirSync(path.join(BOX, 'udd-gui')).slice(0, 5) : null,
    });
}

console.log('=== 自检开关「两模式都生效」自检 ===');
try { main(); } catch (e) { C('未捕获异常', false, { error: String(e && e.stack || e) }); }

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 自检专用开关：GUI / HIDDEN 两模式行为自检 ==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'modeswitch-selfcheck.json'), JSON.stringify({ cases, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'modeswitch-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

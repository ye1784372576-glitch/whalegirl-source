'use strict';

/* ===========================================================================
   接管自检（③ 让位 / ④ 接管后仍在跳 / ⑤ 退出 / ⑥ 恢复）
   ===========================================================================
   跑法：node scripts\takeover-selfcheck.js

   为什么要有它：线上实测到**同一个提醒弹了两次** ——
     hidden 侧 18:00:07 fire=due(18:00) **弹窗已建**
     GUI   侧 18:00:18 fire=due(18:00) **弹窗已建**
   两条调度各跑一份。核心不变量就一条：**任何时刻只有一条 tick 流**。
   本自检在一个脚本里把「hidden 起 → GUI 接管 → GUI 到点触发 → GUI 退出 → hidden 恢复」
   整条走完，逐段断言。

   ⚠️ 隔离要求（红线）：
     · 测试用**独立命名空间** `--lock-suffix=_test` —— 线上实例握着默认那把锁，
       不加后缀就会把**线上值守赶下线**。
     · 测试用**副本库**（真库只读）。
     · 一律 `--no-popup`（不打扰用户、也不与线上双重弹窗）。
     · 所有自己起的进程进 `spawned` 列表，收尾时逐个结束。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, '_probe-takeover');
const STATE = path.join(DIR, 'state');
const EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const HELPER = path.join(ROOT, 'scripts', 'wg-singleinstance.ps1');
const OUT = path.join(ROOT, '_evidence', 'takeover-selfcheck.json');
const SUFFIX = '_test';

const spawned = [];
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lockHeld() {
  const r = spawnSync(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER,
    '-Mode', 'test', '-LockSuffix', SUFFIX], { encoding: 'utf8', windowsHide: true });
  return r.status === 10;               // 10 = HELD
}

function startElectron(args, tag) {
  const out = fs.openSync(path.join(DIR, `${tag}.out.log`), 'a');
  const child = spawn(EXE, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', out, out] });
  spawned.push(child);
  return child;
}

function readHeartbeat(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function lines(file) { return readHeartbeat(file).split(/\r?\n/).filter(Boolean); }
function ticks(text, role) {
  const re = new RegExp(`\\[${role}\\] tick #`, 'g');
  return (text.match(re) || []).length;
}
function durationMs(proc) {
  const t0 = Date.now();
  return () => Date.now() - t0;
}

(async () => {
  // 环境准备：ELECTRON_RUN_AS_NODE 会让 electron 当普通 Node 跑并崩在 ipcMain.handle
  delete process.env.ELECTRON_RUN_AS_NODE;

  fs.mkdirSync(STATE, { recursive: true });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });

  const hiddenLog = path.join(DIR, 'hidden.log');
  const guiLog = path.join(DIR, 'gui.log');
  const hiddenDb = path.join(STATE, 'hidden.sqlite');
  const guiDb = path.join(STATE, 'gui.sqlite');
  for (const f of [hiddenLog, guiLog]) { try { fs.rmSync(f, { force: true }); } catch { } }

  // 副本库 + 一条"约 14 秒后到点"的提醒（供 ④ 用）
  const fx = spawnSync(process.execPath, [path.join(__dirname, 'make-takeover-fixture.js'), guiDb, '14'],
    { encoding: 'utf8', windowsHide: true });
  const fixture = (() => { try { return JSON.parse(fx.stdout); } catch { return { error: fx.stderr || fx.stdout }; } })();
  // hidden 用干净的副本库
  spawnSync(process.execPath, ['-e', 'require("fs").copyFileSync(process.argv[1],process.argv[2])',
    'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite', hiddenDb], { windowsHide: true });

  const result = {
    generatedAt: new Date().toISOString(),
    note: '接管自检：独立命名空间 _test + 副本库 + --no-popup；结束后收尾所有自起进程',
    lockSuffix: SUFFIX,
    fixture,
    realDb: 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite',
  };

  // ---------- 起 hidden ----------
  // ⚠️ `--app=.` 必须显式给：隐藏实例现在会用 `app.getAppPath()` 去**探测存活的 GUI**
  //    （见 main.js 修复②），引用本工程起的进程 appPath = 工程根。
  const hidden1 = startElectron([
    '--app=.', '--hidden', `--db=${hiddenDb}`, `--heartbeat=${hiddenLog}`,
    `--lock-suffix=${SUFFIX}`, '--no-popup', '--tick-seconds=2',
  ], 'hidden1');
  await sleep(5000);
  const beforeTicks = ticks(readHeartbeat(hiddenLog), 'hidden');
  C('起点：hidden 持锁并在跳', lockHeld() && beforeTicks >= 1,
    { lockHeld: lockHeld(), hiddenTicks: beforeTicks, pid: hidden1.pid });

  // ---------- GUI 接管 ----------
  const el = durationMs();
  const gui = startElectron([
    '--app=.', `--db=${guiDb}`, `--heartbeat=${guiLog}`, `--lock-suffix=${SUFFIX}`,
    '--no-popup', '--tick-seconds=2',
    `--respawn-hidden=${hiddenDb}`, `--respawn-heartbeat=${hiddenLog}`,
    '--auto-exit-ms=26000',
  ], 'gui');
  await sleep(6000);

  const hiddenText = readHeartbeat(hiddenLog);
  C('a. hidden 收到让位并**自己退出**（写「让位退出」后 exit）',
    /\[让位\] 收到让位信号/.test(hiddenText) && hidden1.exitCode !== null,
    { handoverLine: /\[让位\]/.test(hiddenText), hiddenExited: hidden1.exitCode !== null, exitCode: hidden1.exitCode });

  const guiText1 = readHeartbeat(guiLog);
  // 修复① 之后的判据：接管**必须真的把锁拿到手**（旧实现只宣告"锁已释放"就 return，
  // 于是出现"看起来接管成功、其实锁空置"→ 计划任务拉起隐藏就并跑）。
  C('a. GUI 接管完成且**实际持锁**（takeover 行 + 拿到锁 行都要有）',
    /\[takeover\] 对方已退出，锁已释放/.test(guiText1) && /拿到锁（Global/.test(guiText1),
    {
      takeoverLine: /\[takeover\] 对方已退出/.test(guiText1),
      gotLockLine: (/\[lock\][^\r\n]*拿到锁（Global[^\r\n]*/.exec(guiText1) || ['(无)'])[0],
      takeoverComplete: /\[takeover\] 接管完成：\*\*GUI 已实际持有锁\*\*/.test(guiText1),
    });

  // 核心不变量：接管完成后只有 GUI 在跳。
  // ⚠️ 基线必须在"接管已完成"这个时点取 —— 第一版我在起 GUI **之前**取了基线，
  //    而 hidden 在收到信号前还正常跳了一拍（2→3），于是断言假失败。
  //    断言本身没错（"之后 hidden 不再新增"），错的是基线取早了。
  const baselineHidden = ticks(readHeartbeat(hiddenLog), 'hidden');
  const guiTicksAtBaseline = ticks(readHeartbeat(guiLog), 'gui');
  await sleep(6000);
  const tw = { hidden: ticks(readHeartbeat(hiddenLog), 'hidden'), gui: ticks(readHeartbeat(guiLog), 'gui') };
  C('a. **任何时刻只有一条 tick 流**（接管后 hidden 行数冻结、GUI 在跳）',
    tw.hidden === baselineHidden && tw.gui > guiTicksAtBaseline,
    { hiddenAtBaseline: baselineHidden, hiddenAfter6s: tw.hidden, guiBefore: guiTicksAtBaseline, guiAfter6s: tw.gui });

  // ---------- ④ GUI 开着时到点会触发 ----------
  // 提醒在 fixture 里是"启动后约 14 秒"，GUI 约在第 6 秒起 → 等到 ~20 秒必然跨过
  await sleep(11000);
  const guiText2 = readHeartbeat(guiLog);
  const fireLine = (guiText2.split(/\r?\n/).find((l) => /fire=due/.test(l)) || '');
  C('b. GUI 窗口开着期间**到点会触发**（fire=due）',
    /fire=due/.test(guiText2),
    { fireLine: fireLine.trim() || '(无)', fixtureTime: fixture.insertedAt });

  // ---------- ⑤/⑥ GUI 退出 → hidden 恢复 ----------
  const tExit = durationMs();
  await new Promise((resolve) => { if (gui.exitCode !== null) return resolve(); gui.on('exit', resolve); setTimeout(resolve, 20000); });
  const exitSec = tExit() / 1000;
  const guiText3 = readHeartbeat(guiLog);
  C('⑤ GUI 优雅自退（不靠杀进程）', gui.exitCode !== null,
    { exitCode: gui.exitCode, secondsFromStartOfWait: Number(exitSec.toFixed(1)) });
  C('⑥ 退出时发起重拉（handover + respawn 两行都在）',
    /GUI 退出 → 释放锁并把隐藏实例拉回来/.test(guiText3) && /\[respawn\] 已重新拉起隐藏实例/.test(guiText3),
    { handover: /释放锁并把隐藏实例拉回来/.test(guiText3), respawn: /\[respawn\] 已重新拉起/.test(guiText3) });

  await sleep(7000);
  const hiddenAfter = ticks(readHeartbeat(hiddenLog), 'hidden');
  C('c. hidden 被拉回、**重新持锁并继续跳**',
    hiddenAfter > tw.hidden && lockHeld(),
    { hiddenTicksBeforeRespawn: tw.hidden, hiddenTicksAfterRespawn: hiddenAfter, lockHeld: lockHeld() });

  // 顺便确认新 hidden 是"会跑"的（不是空转的僵尸）
  await sleep(5000);
  const hiddenFinal = ticks(readHeartbeat(hiddenLog), 'hidden');
  C('c. 恢复后的 hidden 持续在跳（再等 5 秒仍有新增）', hiddenFinal > hiddenAfter,
    { after: hiddenAfter, final: hiddenFinal });

  // 注意：result.cases/pass/total 一律在**最后**（收尾断言 push 完之后）再赋值 ——
  // 第一版在这里先赋了一次值，收尾那条断言 push 晚了，于是它压根没进统计。

  /* ==========================================================================
     🔴 d. **新相位**（2026-10-11 事故漏掉的那个）：**GUI 先跑着，再"任务拉起隐藏实例"**
     ==========================================================================
     线上事故原文（用户实测）：
       计划任务在 **00:22:12** 起了一个隐藏实例（PID 2868，**抢锁成功**），
       而**用户开着的 GUI（PID 29092）还在跑** → 两个调度者同时在跳
       （GUI `tick #737`、隐藏 `tick #1`）。
     根因两条（均已修）：① GUI 接管时**没真的持锁** → 锁空置；
     ② 隐藏实例**只看锁空不空、不看有没有 GUI 活着** → 锁一空就抢锁开调度。

     这一相位专门复现"①造成锁空置"之后 ② 的表现：**再起一个 GUI 但用 `--lock-suffix`
     之外的手段**太绕，这里直接按事故形态来 —— GUI 在跑（持锁），再起隐藏；
     隐藏**必须自己让位退出**，不得抢锁、不得跳。
     判据用"行数冻结 + 锁仍被 GUI 持有 + 该隐藏进程已退出"三件套，
     确保区分"真的只有一条 tick 流"与"两条恰好没撞上"。
     ========================================================================== */
  const hiddenAnnexLog = path.join(DIR, 'hidden-annex.log');
  const guiAnnexLog = path.join(DIR, 'gui-annex.log');
  for (const f of [hiddenAnnexLog, guiAnnexLog]) { try { fs.rmSync(f, { force: true }); } catch { } }

  // 起一个"干净"GUI（不带 --respawn，避免它退出时又拉隐藏干扰这一段）
  // ⚠️ auto-exit 必须**明显长于本段等待**：隐藏侧对"正在退场的 GUI"是**有界重试**的
  //    （见 main.js 的 GUI_PROBE_ATTEMPTS=6 × 900ms ≈ 4.5s），如果 GUI 在等待窗口里
  //    自己退了，隐藏就会正确地接管 —— 那这一段的前提（GUI 活着）就不成立了。
  const gui2 = startElectron([
    '--app=.', `--db=${hiddenDb}`, `--heartbeat=${guiAnnexLog}`, `--lock-suffix=${SUFFIX}`,
    '--no-popup', '--tick-seconds=2', '--auto-exit-ms=60000',
  ], 'gui2');
  await sleep(6000);
  const gui2Text = readHeartbeat(guiAnnexLog);
  // 注意：这段的前提是"**另一个** GUI 已在跑" —— 所以 gui2 大概率是"无需接管"（锁空）
  // 或"接管后持锁"两种之一。用"锁被占 + 有拿到锁/已持锁的留痕"来判，别写死是哪条路径。
  const gui2GotLock = /拿到锁（|已在持锁（重入/.test(gui2Text);
  const gui2Holds = lockHeld() && gui2GotLock;
  C('d. 前提：GUI 在跑且**实际持锁**（复现事故的锁状态）', gui2Holds,
    {
      lockHeld: lockHeld(),
      gotLockLine: gui2GotLock,
      tookOver: /\[takeover\] 检测到已有实例持锁/.test(gui2Text),
      noTakeoverNeeded: /没有其它实例持锁，无需接管/.test(gui2Text),
      holdingLine: (/\[lock\][^\r\n]*/.exec(gui2Text) || ['(无)'])[0],
    });

  const gui2TicksBefore = ticks(gui2Text, 'gui');
  const hiddenAnnex = startElectron([
    '--app=.', '--hidden', `--db=${hiddenDb}`, `--heartbeat=${hiddenAnnexLog}`,
    `--lock-suffix=${SUFFIX}`, '--no-popup', '--tick-seconds=2',
    // ⚠️ 必须把探测窗口压短：线上默认 **45 秒**（为了长于"GUI 退出残留"），
    //    而这条相位验的是"**确认有活 GUI** → 让位"这条快路径。
    //    不压短的话，13 秒的断言窗口里它还在等，exitCode 还是 null → 假失败。
    '--probe-total-ms=3000',
  ], 'hidden-annex');
  // 等待必须**长于**隐藏侧的有界重试窗口（这里压到 3s）+ 退出耗时，否则断言时它还在重试
  await sleep(13000);

  const annexText = readHeartbeat(hiddenAnnexLog);
  const gui2Text2 = readHeartbeat(guiAnnexLog);
  // ⚠️ **2026-10-12 之后这条相位的语义变了**（用户指示的取舍反转）：
  //    现在"窗口走完仍看到 GUI 且**没有退出标记**"按「**我来值守**」处理，不再无条件让位。
  //    理由：让给一个"永远不干活的僵尸"= 漏提醒（不可挽回），而多跑一次只是多弹一次。
  //    所以这条相位**两种结果都算通过**，但必须满足**核心不变量**：
  //      · 让位 → 干净 exit 0、零 tick；  · 值守 → 拿锁、有 tick。
  //    真正"错"的结果是**既不让位也不干活**（僵尸）——那是事故当天的形态。
  const annexYielded = /\[让位\] 探测到存活 GUI 实例/.test(annexText);
  // ⚠️ "自己接管"有两种时刻：**已持锁在跳**，或**刚决定接管、还在等锁放开**。
  //    断言要把这两者都算作"没变成僵尸"，否则会在"等锁"那几秒里假失败。
  const annexDecidedServe = /按「我来值守」处理/.test(annexText)
    || /读到「GUI 正在退出」标记/.test(annexText)
    || /已决定值守但锁还没放开/.test(annexText)
    || /hidden 拿到锁/.test(annexText);
  const annexServing = ticks(annexText, 'hidden') > 0;
  C('d. ★隐藏实例对"存活 GUI"只会有两种结果：**干净让位** 或 **自己接管**（绝不"都不干"）',
    (annexYielded && hiddenAnnex.exitCode === 0 && ticks(annexText, 'hidden') === 0)
    || annexDecidedServe
    || annexServing,
    {
      handoverLine: (/\[让位\][^\r\n]*/.exec(annexText) || ['(无)'])[0],
      hiddenExited: hiddenAnnex.exitCode !== null,
      exitCode: hiddenAnnex.exitCode,
      yielded: annexYielded, decidedServe: annexDecidedServe, serving: annexServing,
      ticks: ticks(annexText, 'hidden'),
      note: '线上窗口 45s；本相位 --probe-total-ms=3000 只是压短窗口，不改变取舍逻辑',
    });
  C('d. ★该隐藏实例**要么让位、要么自己持锁**，绝不出现"两个都在跳"',
    !(ticks(annexText, 'hidden') > 0 && ticks(gui2Text2, 'gui') > 0),
    { hiddenTicks: ticks(annexText, 'hidden'), guiTicks: ticks(gui2Text2, 'gui'), lockHeld: lockHeld() });
  C('d. ★让位时是**干净退出（exit 0）**，不算失败 —— 否则计划任务 RestartOnFailure 会每分钟拉起来反复抢',
    !annexYielded || hiddenAnnex.exitCode === 0,
    {
      exitCode: hiddenAnnex.exitCode, yielded: annexYielded,
      taskRestartPolicy: 'RestartOnFailure Count=3 / PT1M（非 0 退出才会被重试）',
    });

  // 核心不变量（新相位）：隐藏让位后，**仍然只有 GUI 一条 tick 流**
  const gui2TicksAfter = ticks(gui2Text2, 'gui');
  C('d. ★核心不变量：隐藏让位后仍然只有**一条** tick 流（GUI 在跳、隐藏零 tick）',
    gui2TicksAfter > gui2TicksBefore && ticks(readHeartbeat(hiddenAnnexLog), 'hidden') === 0,
    { guiTicksBefore: gui2TicksBefore, guiTicksAfter: gui2TicksAfter, hiddenTicks: ticks(readHeartbeat(hiddenAnnexLog), 'hidden') });

  // 让 gui2 自己退（--auto-exit-ms=30000），等它走完再进收尾，免得它和收尾抢
  await new Promise((resolve) => { if (gui2.exitCode !== null) return resolve(); gui2.on('exit', resolve); setTimeout(resolve, 30000); });
  await sleep(1500);

  /* ==========================================================================
     🔴 e. **取舍修正的正反两条**（用户 2026-10-11 指出我搞反了方向）
     ==========================================================================
     "探测失败"与"确认有 GUI"是**两种不同事实**，绝不能走同一个出口：
       · 探测成功 + 真有 GUI → **我知道有** → 让位退出（GUI 是优先者）
       · 探测失败           → **我不知道** → **照常值守**（只写警告）
     我原来的实现把"我不知道"也按"我知道有"处理（保守退出），代价是：
       **提醒全断**，且退出码 0 → `RestartOnFailure` 不重试 → 到下次登录都不恢复。
     而"照常值守"最坏只是**多弹一次窗**（用户看得见、可自愈）。
     **提醒断掉比多弹一次糟得多** —— 正是这一整天在防的事。
     ========================================================================== */
  // 正：探测失败 → 仍然开工（有警告 + 有 tick）
  // ⚠️ 必须先等测试命名空间的锁**真的空出来** —— 相位 d 里那个让位的隐藏可能还没释放锁，
  //    否则本实例会"拿到 BUSY → 已有实例在跑 → 退出"，于是这条断言测的就不是探测路径了
  //    （第一版就栽在这里：警告行正确出现，但 tick 数 0，看着像修复没生效）。
  // ⚠️ 窗口要留足：相位 d 的隐藏要先探完 `--probe-total-ms`（3s）再走退出路径，
  //    而退出本身要几秒（Electron 拆窗口/GPU 子进程）。原来只等 10s → 实测不够。
  for (let i = 0; i < 80 && lockHeld(); i += 1) await sleep(500);
  C('e. 前置：测试命名空间的锁已空出（否则测不到"探测失败仍开工"这条路径）', !lockHeld(),
    { lockHeld: lockHeld() });

  const failLog = path.join(DIR, 'probe-fail.log');
  try { fs.rmSync(failLog, { force: true }); } catch { }
  const failInst = startElectron([
    '--app=.', '--hidden', `--db=${hiddenDb}`, `--heartbeat=${failLog}`,
    `--lock-suffix=${SUFFIX}`, '--no-popup', '--tick-seconds=2',
    '--probe-gui-fail=自检注入：CIM 查询失败', '--exit-after=26',
  ], 'probe-fail');
  // 等足：它可能要**等锁放开**（最多 20s，因为相位 d 起的隐藏/还活着的 GUI 刚走，
  // 退出路径本身要几秒）+ exit-after=26s。等不够就会看到 exitCode=null 的假失败。
  await sleep(30000);
  const failText = readHeartbeat(failLog);
  // ⚠️ 区分两类 `[让位]` 行（2026-10-12 之后新增了"我接管"这类，不能再用裸 `[让位]` 判）：
  //    · **让给别人**：`探测到存活 GUI 实例` / `收到让位信号` / `结论：GUI 已明确声明退出`
  //    · **自己接管**：`读到「GUI 正在退出」标记` / `结论：未发现存活 GUI` / `等它释放`
  //    探测失败这一相位要断言的是**没有让给别人**（自己接管是允许的、而且是正确方向）。
  const yieldToOther = /\[让位\] 探测到存活 GUI|\[让位\] 收到让位信号|\[让位\] 结论：GUI 已明确声明退出/;
  const serveMyself = /\[让位\] 读到「GUI 正在退出」标记|\[让位\] 结论：未发现存活 GUI|\[让位\] 已决定值守但锁还没放开/;
  C('e. ★探测失败 → **仍然开工**（写显式警告，且真的在跳）',
    /\[警告\] GUI 探测失败/.test(failText) && ticks(failText, 'hidden') >= 1,
    {
      warningLine: (/\[警告\][^\r\n]*/.exec(failText) || ['(无)'])[0],
      hiddenTicks: ticks(failText, 'hidden'),
      reminderLoop: /reminder loop start/.test(failText),
      // 反证：绝不能出现"因为探测失败而**让给别人**"的写法（自己接管是允许的）
      wronglyYielded: yieldToOther.test(failText),
      serveMyself: serveMyself.test(failText),
    });
  C('e. ★探测失败**不是"让给别人"**：没有任何"让给别的实例"的行（自己接管是允许的、也是正确方向）',
    !yieldToOther.test(failText),
    {
      anyYieldLine: (/\[让位\][^\r\n]*/.exec(failText) || ['(无)'])[0],
      exitCode: failInst.exitCode,
      // ⚠️ 退出码：探测失败 + 要开工时它是**非 0**（标记成异常，让计划任务的重试兜住）——
      //    这条是 2026-10-12 之后的新约定；旧断言写的是 `=== 0`，已不适用。
      note: '期望非 0（异常标记）而不是 0；关键是没有"让位"行',
    });


  // 收尾：自己起的进程一个不留（红线）
  // ⚠️ 两个坑：
  //   ① ⑥ 重拉出来的 hidden 是 **detached** 的（spawn detached:true），**不在 spawned 列表里** ——
  //      只 kill 列表内进程会漏掉它，锁自然还 HELD。必须先按命令行把它找出来。
  //   ② 锁释放是**异步**的（持有锁的是 PowerShell 助手子进程，每 250ms 探一次父进程在不在），
  //      掐完立刻查一定是 HELD —— 那是"还没反应过来"，不是残留。所以要轮询等。
  const killed = [];
  // 先收 spawned 里的
  for (const c of spawned) {
    if (c.exitCode === null) { try { c.kill(); killed.push(c.pid); } catch { } }
  }
  await sleep(800);
  // 再按命令行找**本自检拉起的** electron（限 node_modules 路径 + _probe-takeover 或 _test 后缀），
  // 绝不碰线上实例（线上跑的是 app\electron\...，且不带 _test）
  const q = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | " +
    "Where-Object { $_.CommandLine -like '*WhaleGirl.Web*' -and $_.CommandLine -like '*_test*' } | " +
    "Select-Object -ExpandProperty ProcessId",
  ], { encoding: 'utf8', windowsHide: true });
  const extra = (q.stdout || '').split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
  for (const pid of extra) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      killed.push(pid);
    } catch { }
  }
  let lockFreeAfterCleanup = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    await sleep(500);
    if (!lockHeld()) { lockFreeAfterCleanup = true; break; }
  }
  const cleanup = {
    killedPids: killed,
    foundByCommandLine: extra,
    waitedMsForLockRelease: Date.now() - t0,
    lockAfterCleanup: lockFreeAfterCleanup ? 'FREE' : 'HELD',
  };
  // ⚠️ 这条断言必须在 pass/total 统计**之前** push（第一版 push 晚了，结果它没被计入）
  C('收尾：自起进程已清、测试命名空间的锁已释放', lockFreeAfterCleanup, cleanup);

  result.cleanup = cleanup;
  result.cases = cases;
  result.pass = cases.filter((c) => c.pass).length;
  result.total = cases.length;
  result.evidence = { hiddenLog, guiLog, hiddenDb, guiDb };

  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  const out = ['=== 接管自检（独立命名空间 _test + 副本库 + --no-popup）==='];
  for (const c of cases) out.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.detail)}`);
  out.push('', `合计 ${result.total} 条，通过 ${result.pass}，失败 ${result.total - result.pass}`);
  out.push(`收尾：结束自起进程 ${killed.length} 个（${killed.join(',') || '无'}），`
    + `等锁释放 ${result.cleanup.waitedMsForLockRelease} ms → 锁=${result.cleanup.lockAfterCleanup}`);
  fs.writeFileSync(OUT.replace(/\.json$/, '.log'), out.join('\r\n') + '\r\n', 'utf8');
  process.stdout.write(out.join('\n') + '\n');
  process.exitCode = result.pass === result.total ? 0 : 1;
})();

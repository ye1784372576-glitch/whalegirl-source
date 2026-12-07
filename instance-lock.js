'use strict';

/* ===========================================================================
   六段生命周期 · Electron 侧（阶段 5c）
   ===========================================================================
   ① 启动 → ② 常驻 → ③ 接管 → ④「接管之后」（窗口开着/最小化仍要有调度）
   → ⑤ 退出 → ⑥ 退出后恢复

   具名对象**一律用 Electron 专属前缀**（第三套名字）：
     Global\WhaleGirl_Electron_SingleInstance
     Global\WhaleGirl_Electron_ExitSignal_<user>
     Global\WhaleGirl_Electron_Takeover_<user>
   —— PS 线是 Global\WhaleGirl_*，WPF 线是 Global\WhaleGirl_WPF_*。
   **绝不复用**，所以开发期不可能给正在值班的 WPF/PS 实例发让位信号。

   Node 没有 CreateMutex/OpenEvent，所以借 scripts\wg-singleinstance.ps1 这个
   PowerShell 子进程**持有**具名 Mutex（父进程活着它就活着，父进程一退它就退、
   Mutex 随之释放）。

   ⚠️ 关窗重拉（⑥）默认**不真跑**：`startScheduledTask` 要先过闸门
   （任务 action 指向的就是本程序）。当前任务是 WPF 线的 exe → 闸门必然拦住，
   所以现在跑它是安全的；等用户切换任务指向后才真的会 Start。
   =========================================================================== */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.join(__dirname);
const HELPER = path.join(PROJECT_ROOT, 'scripts', 'wg-singleinstance.ps1');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const DEFAULT_TASK_NAME = 'WhaleGirl-StudyAssistant';

/**
 * 命名空间后缀。空 = 生产那套名字。
 * 自检传 `_test`（main.js 侧 `--lock-suffix=_test`），与线上实例零交集 ——
 * 否则自检起 GUI 时会去抢**线上值守**的锁、甚至把线上实例赶下线。
 */
let LOCK_SUFFIX = '';
function setLockSuffix(s) { LOCK_SUFFIX = s ? String(s) : ''; }
function getLockSuffix() { return LOCK_SUFFIX; }

/** 对象名（便于日志与自检断言） */
function lockNames(suffix = LOCK_SUFFIX) {
  const user = process.env.USERNAME || '';
  return {
    mutex: `Global\\WhaleGirl_Electron_SingleInstance${suffix}`,
    exitEvent: `Global\\WhaleGirl_Electron_ExitSignal_${user}${suffix}`,
    takeoverEvent: `Global\\WhaleGirl_Electron_Takeover_${user}${suffix}`,
  };
}

function runHelper(args, timeoutMs = 15000) {
  const full = LOCK_SUFFIX ? [...args, '-LockSuffix', LOCK_SUFFIX] : args;
  const r = spawnSync(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER, ...full], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
  });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** 锁被别的实例占着？ */
function testOtherInstance() {
  const r = runHelper(['-Mode', 'test']);
  return r.code === 10;                       // 10 = HELD
}

/**
 * 起一个持有具名 Mutex 的子进程。
 * @returns {{ok:boolean, child?:ChildProcess, reason?:string}}
 */
function acquire(parentPid, opts = {}) {
  const baseArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER,
    '-Mode', 'hold', '-ParentPid', String(parentPid)];
  if (LOCK_SUFFIX) baseArgs.push('-LockSuffix', LOCK_SUFFIX);
  if (opts.watchExit) baseArgs.push('-WatchExit');
  const child = spawn(PS_EXE, baseArgs, { windowsHide: true });
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    let exitSignaled = false;
    child.stdout.on('data', (d) => {
      buf += String(d);
      if (!settled) {
        if (buf.includes('ACQUIRED')) { settled = true; resolve({ ok: true, child }); }
        else if (buf.includes('BUSY')) { settled = true; resolve({ ok: false, reason: 'BUSY' }); }
      }
      if (!exitSignaled && buf.includes('SIGNALED_EXIT')) {
        exitSignaled = true;
        if (typeof opts.onExitSignal === 'function') opts.onExitSignal();
      }
    });
    child.on('exit', (c) => {
      if (!settled) { settled = true; resolve({ ok: false, reason: 'helper exited ' + c }); }
    });
    setTimeout(() => {
      if (!settled) { settled = true; resolve({ ok: false, reason: 'timeout' }); }
    }, 8000);
  });
}

/** 请求已有实例让位退出（只对**我们的**第三套事件名生效）。 */
function signalOtherExit() { return runHelper(['-Mode', 'signal', '-Kind', 'exit']); }
function signalTakeover() { return runHelper(['-Mode', 'signal', '-Kind', 'takeover']); }

/* ---------------------------------------------------------------------------
   🔴 探测"有没有存活的 GUI 实例"（2026-10-11 事故后的新增判据）
   ---------------------------------------------------------------------------
   事故：隐藏实例**只看锁空不空**。而 GUI 那次接管**根本没拿到锁**（它只等锁释放就
   宣布接管成功，见 main.js 的 takeoverFromHidden），于是锁是**空置**的 ——
   计划任务一拉起隐藏实例，它看到锁空就抢锁、开调度 → **两个调度者同时跳**
   （实测 GUI `tick #737`、隐藏 `tick #1` 并跑）。

   ⇒ 判据补一条：**隐藏实例启动时先探测有没有存活的 GUI**，有就立刻让位退出，
   **不许抢锁开调度**。为什么不能只看锁：锁"空着"可能是「GUI 活着但没持锁」
   （就是本次事故），也可能真的没人。

   安全性（本机没有跨用户隐藏窗口的可靠做法）：
     · 用 `Get-CimInstance Win32_Process` 枚举命令行含本应用目录的 electron 进程；
     · **只认 `process.execPath` 同名**的 exe，避免误伤别的 electron 应用；
     · 命令行里带 `--hidden` 的不算 GUI；
     · **排除自己**（用 `process.pid`，不能只排除"父进程"，隐藏实例自己也是一条进程）。
   ⚠️ 查询本身失败时**保守当"有 GUI"**（宁可让值守不启动，也不要造出第二条 tick 流）。
   --------------------------------------------------------------------------- */
/**
 * 探测"有没有存活的 GUI 实例"。
 *
 * @param {string|null} appPath 应用目录（主进程 `app.getAppPath()`）
 * @param {string|null} suffix  本实例的锁命名空间后缀（`--lock-suffix`）
 *
 * ⚠️ **必须按 suffix 分组**：自检实例（`--lock-suffix=_test`）与线上实例是**两套独立命名空间**
 *    （连具名锁都是两个名字），所以自检的隐藏实例**不该**被"用户开着的线上 GUI"挡住 ——
 *    否则自检永远跑不起来。反过来，线上隐藏实例也绝不该让位给一个测试 GUI。
 *    实测踩到：加了 GUI 探测后，自检的 hidden 立刻被线上 GUI（PID 29092）挡住而全员退出，
 *    老相位 a/c 全红 —— 那就是这个泄漏。
 */
function findLiveGui(appPath = null, suffix = LOCK_SUFFIX) {
  const psExe = PS_EXE;
  // ⚠️ 值直接**内嵌**进脚本，不要用 `-args` —— 实测 `powershell -Command <block> -args ...`
  //    会把 `-args` 当成脚本块的参数名，报「找不到与参数名称"args"匹配的参数」。
  //    内嵌时用单引号包裹，并把值里的单引号双写转义（路径里出现单引号的情况）。
  const q = (s) => `'${String(s == null ? '' : s).replace(/'/g, "''")}'`;
  // ⚠️ 比较**统一斜杠方向**：命令行里是 `"D:\WhaleGirl.Web\app\src"`（反斜杠），
  //    而调用方可能传正斜杠（我自己测时就传了 `/`）→ `-like "*D:/…*"` 永远不匹配。
  //    `/+` 一起收：从 PowerShell 传参时反斜杠可能被二次转义（变成 `\\`）。
  const normApp = (s) => String(s == null ? '' : s).replace(/[\\/]+/g, '/');
  const wantSuffix = String(suffix || '');
  const script = [
    `$app = ${q(normApp(appPath))}`,
    `$self = ${Number(process.pid)}`,
    `$wantSuffix = ${q(wantSuffix)}`,
    '$hits = @()',
    // 只看 electron.exe：一个 Electron 应用会有多个进程（主/渲染/GPU/utility），
    // 而**渲染与 GPU 子进程的命令行里也带 app 路径**（`--app-path=...`）。
    "foreach ($p in (Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\")) {",
    '  if ($p.ProcessId -eq $self) { continue }',
    '  $cmd = $p.CommandLine',
    '  if (-not $cmd) { continue }',
    // 主进程**没有** --type=（--type=renderer/gpu-process/utility 都是子进程）
    "  if ($cmd -like '*--type=*') { continue }",
    "  if ($cmd -like '*--hidden*') { continue }",
    // 命名空间分组：命令行里的 --lock-suffix 必须与本实例**完全一致**
    // （都为空 = 生产组；都为 _test = 自检组）。
    // ⚠️ 这里刻意**不用正则** —— 反斜杠类（`\s`）穿过 "Node 模板串 → PowerShell 双引号串"
    //    两层转义后会被 PowerShell 吃掉，实测报「缺少 )」。改成纯字符串拆分，零转义。
    '  $otherSuffix = ""',
    '  foreach ($tok in $cmd.Split(" ")) {',
    '    if ($tok.StartsWith("--lock-suffix=")) { $otherSuffix = $tok.Substring(14).TrimEnd([char]34) }',
    '  }',
    '  if ($otherSuffix -ne $wantSuffix) { continue }',
    '  if ($app) {',
    '    $cmdNorm = $cmd.Replace("\\", "/")',
    '    if ($cmdNorm -notlike "*$app*") { continue }',
    '  }',
    '  $hits += [pscustomobject]@{ pid = $p.ProcessId; cmd = $cmd }',
    '}',
    'if ($hits.Count -eq 0) { "" } else { $hits | ConvertTo-Json -Compress }',
  ].join('\n');
  const r = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 25000 });
  if (r.status !== 0) {
    return { ok: false, gui: null, reason: `查询失败 exit=${r.status} ${(r.stderr || '').slice(0, 160)}` };
  }
  const out = (r.stdout || '').trim();
  if (!out) return { ok: true, gui: null, reason: 'none' };
  try {
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const first = list.find((x) => x && x.pid);
    return { ok: true, gui: first ? { pid: first.pid, cmd: String(first.cmd).slice(0, 220) } : null, reason: first ? 'found' : 'none' };
  } catch (e) {
    return { ok: false, gui: null, reason: `解析失败：${e.message} / out=${out.slice(0, 120)}` };
  }
}

/** 阻塞等让位信号（给隐藏实例的监听线程用）。 */
function waitExitSignal(timeoutSec) {
  const baseArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER,
    '-Mode', 'wait', '-Kind', 'exit', '-TimeoutSec', String(timeoutSec)];
  if (LOCK_SUFFIX) baseArgs.push('-LockSuffix', LOCK_SUFFIX);
  const child = spawn(PS_EXE, baseArgs, { windowsHide: true });
  let buf = '';
  child.stdout.on('data', (d) => { buf += String(d); });
  return new Promise((resolve) => {
    child.on('exit', () => resolve(buf.includes('SIGNALED') ? 'signaled' : 'timeout'));
  });
}

function killHolder(child) {
  if (!child) return;
  try { child.kill(); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// ⑥ 关窗重拉：**带闸门**，只有任务 action 指向本程序时才真的 Start
// ---------------------------------------------------------------------------
function getTaskActionPath(taskName = DEFAULT_TASK_NAME) {
  const r = spawnSync('schtasks', ['/query', '/tn', taskName, '/xml'], { encoding: 'utf8', windowsHide: true });
  const xml = (r.stdout || '');
  const m = /<Command>([\s\S]*?)<\/Command>/.exec(xml);
  return { command: m ? m[1].trim() : null, raw: xml.slice(0, 400) };
}

function shouldStartTask(taskActionPath, selfExePath) {
  if (!taskActionPath || !selfExePath) return false;
  try {
    return path.resolve(taskActionPath.trim().replace(/^"|"$/g, '')).toLowerCase()
      === path.resolve(selfExePath.trim().replace(/^"|"$/g, '')).toLowerCase();
  } catch { return false; }
}

/**
 * @returns {{go:boolean, log:string}}
 */
function decideStartTask(taskName = DEFAULT_TASK_NAME, selfExePath = process.execPath) {
  const a = getTaskActionPath(taskName);
  const go = shouldStartTask(a.command, selfExePath);
  return {
    go,
    taskAction: a.command,
    selfExePath,
    log: go
      ? `[handover] 闸门通过：任务 ${taskName} 指向的就是本程序（${a.command}）→ 准备重新拉起后台实例。`
      : `[handover] 闸门拦住：任务 ${taskName} 指向的不是本程序（任务=${a.command || '(查不到)'}，本程序=${selfExePath}）→ **不动作**。`,
  };
}

/**
 * ⑥ 关窗重拉：先过闸门（任务 action 指向本程序才真的 Start）。
 * `spawnHiddenFallback` 是**自检专用**的替代路径：不碰计划任务，
 * 直接按同样参数再起一个隐藏实例（生产不用它）。
 */
function startScheduledTask(taskName = DEFAULT_TASK_NAME) {
  const r = spawnSync('schtasks', ['/Run', '/TN', taskName], { encoding: 'utf8', windowsHide: true });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

module.exports = {
  DEFAULT_TASK_NAME, testOtherInstance, acquire, signalOtherExit, signalTakeover,
  waitExitSignal, killHolder, getTaskActionPath, shouldStartTask, decideStartTask,
  startScheduledTask, runHelper, setLockSuffix, getLockSuffix, lockNames,
  findLiveGui,
};

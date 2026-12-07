'use strict';

const fs = require('node:fs');
const path = require('node:path');
const il = require('./instance-lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GUI_QUITTING_MARKER_TTL_MS = 5 * 60 * 1000;

/** 同步睡（只在退出路径上用：事件循环可能已被拆掉）。 */
function spawnSyncSleep(ms) {
  try {
    require('node:child_process').spawnSync('powershell.exe',
      ['-NoProfile', '-Command', `Start-Sleep -Milliseconds ${Math.max(0, Math.floor(ms))}`],
      { windowsHide: true, stdio: 'ignore' });
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

function createLifecycleController({
  rootDir,
  app,
  flags,
  hiddenMode,
  lockSuffix,
  noTakeover,
  respawnHiddenPath,
  heartbeatPath,
  heartbeat,
}) {
  const GUI_PROBE_TOTAL_MS = Number(flags['probe-total-ms']) > 0
    ? Number(flags['probe-total-ms'])
    : 45000;
  const GUI_PROBE_GAP_MS = 900;
  const GUI_LOCK_WAIT_MS = 20000;

  let lockChild = null;
  let lockAcquired = false;
  let quitting = false;
  let respawned = false;
  let trayQuitRequested = false;
  let guiExitHardDeadline = null;
  let exitSignalArmed = false;
  let exitSignalPending = false;
  let probeGuiFn = () => il.findLiveGui(app.getAppPath(), il.getLockSuffix());

  function setProbeGuiFn(fn) {
    probeGuiFn = fn;
  }

  function guiQuittingMarkerPath(suffix = lockSuffix) {
    const dir = path.join(rootDir, '_evidence');
    return path.join(dir, `gui-quitting${suffix ? '-' + String(suffix).replace(/[^\w.-]/g, '_') : ''}.marker`);
  }

  function writeGuiQuittingMarker(reason) {
    try {
      fs.mkdirSync(path.dirname(guiQuittingMarkerPath()), { recursive: true });
      fs.writeFileSync(guiQuittingMarkerPath(), JSON.stringify({
        pid: process.pid, at: Date.now(), reason: String(reason || ''),
      }), 'utf8');
      return true;
    } catch (e) {
      heartbeat(`[让位] 写「正在退出」标记失败（不影响退出）：${e.message}`);
      return false;
    }
  }

  function readGuiQuittingMarker() {
    try {
      const p = guiQuittingMarkerPath();
      if (!fs.existsSync(p)) return null;
      const st = fs.statSync(p);
      let pid = null;
      let reason = '';
      try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); pid = j.pid; reason = j.reason; } catch { /* 容忍半截文件 */ }
      const ageMs = Date.now() - Number(st.mtimeMs || 0);
      return { stale: ageMs > GUI_QUITTING_MARKER_TTL_MS, pid, reason, ageMs };
    } catch { return null; }
  }

  function triggerYieldExit() {
    if (quitting) return;
    heartbeat('[让位] 收到让位信号 → 隐藏实例退出，调度交给 GUI（③ 接管）');
    quitting = true;
    app.quit();
  }

  async function acquireOwnLock(role) {
    if (lockAcquired) {
      heartbeat(`[lock] ${role} 已在持锁（重入，跳过）`);
      return true;
    }
    try {
      const r = await il.acquire(process.pid, {
        watchExit: hiddenMode,
        onExitSignal: () => {
          if (exitSignalArmed) triggerYieldExit();
          else exitSignalPending = true;
        },
      });
      if (r.ok) {
        lockChild = r.child;
        lockAcquired = true;
        heartbeat(`[lock] ${role} 拿到锁（${il.lockNames().mutex}）`);
      } else {
        heartbeat(`[lock] ${role} 没拿到锁：${r.reason}`);
      }
      return r.ok;
    } catch (e) {
      heartbeat(`[lock] ${role} 抢锁异常：${e.message}`);
      return false;
    }
  }

  async function takeoverFromHidden() {
    if (noTakeover) { heartbeat('[takeover] --no-takeover：不主动让位（负对照用）'); return false; }
    const held = il.testOtherInstance();
    if (!held) {
      heartbeat('[takeover] 没有其它实例持锁，无需接管');
      return false;
    }

    // 若持锁者本来就是另一个存活 GUI，不再发让位信号空等 12 秒
    try {
      const live = probeGuiFn();
      if (live && live.ok && live.gui) {
        heartbeat(`[takeover] 已有存活 GUI 实例（PID ${live.gui.pid}）持锁，跳过 12s 让位等待`);
        return false;
      }
    } catch { /* 探测异常则继续原流程 */ }

    heartbeat('[takeover] 检测到已有实例持锁 → 发让位信号');
    il.signalOtherExit();

    const t0 = Date.now();
    let freed = false;
    while (Date.now() - t0 < 12000) {
      await sleep(500);
      if (!il.testOtherInstance()) {
        freed = true;
        heartbeat(`[takeover] 对方已退出，锁已释放（等了 ${Date.now() - t0} ms）`);
        break;
      }
    }
    if (!freed) {
      heartbeat('[takeover] 对方 12 秒内没退出 → 不抢锁，本实例不跑调度（避免出现第二条 tick 流）');
      return false;
    }

    for (let i = 1; i <= 5; i += 1) {
      const ok = await acquireOwnLock(`gui（接管后第 ${i} 次尝试）`);
      if (ok) {
        heartbeat('[takeover] 接管完成：**GUI 已实际持有锁**，由 GUI 跑调度');
        return true;
      }
      await sleep(500);
    }
    heartbeat('[takeover] ❌ 对方已退位但**本实例没能拿到锁** → 不跑调度（宁可只读展示，也不出第二条 tick 流）');
    return false;
  }

  function watchExitSignal() {
    exitSignalArmed = true;
    if (exitSignalPending) {
      triggerYieldExit();
    }
  }

  function respawnHidden() {
    const { spawn } = require('node:child_process');
    const launch = (exe, argv) => {
      let out = null;
      try {
        out = heartbeatPath
          ? fs.openSync(heartbeatPath.replace(/\.log$/, '') + '-respawn.log', 'a')
          : fs.openSync(path.join(rootDir, '_evidence', 'respawn-side.log'), 'a');
      } catch { out = 'ignore'; }
      const child = spawn(exe, argv, {
        detached: true, windowsHide: true, stdio: out === 'ignore' ? 'ignore' : ['ignore', out, out],
      });
      child.unref();
      return child.pid;
    };

    if (respawnHiddenPath) {
      const argv = [
        rootDir,
        '--hidden',
        `--db=${respawnHiddenPath}`,
      ];
      if (flags['tick-seconds']) argv.push(`--tick-seconds=${flags['tick-seconds']}`);
      if (lockSuffix) argv.push(`--lock-suffix=${lockSuffix}`);
      const hbOut = flags['respawn-heartbeat']
        ? path.resolve(String(flags['respawn-heartbeat']))
        : (heartbeatPath ? heartbeatPath.replace(/\.log$/, '') + '-hidden.log' : null);
      if (hbOut) argv.push(`--heartbeat=${hbOut}`);
      argv.push('--no-popup', '--allow-real-write');
      const pid = launch(process.execPath, argv);
      heartbeat(`[respawn] 已重新拉起隐藏实例（pid=${pid}，心跳=${hbOut}，argv=${argv.join(' ')}）`);
      return { go: true, via: 'respawn-hidden', pid, argv, heartbeat: hbOut };
    }

    const d = il.decideStartTask(il.DEFAULT_TASK_NAME, process.execPath);
    heartbeat(d.log);
    if (!d.go) return { go: false, via: 'task', gated: true, taskAction: d.taskAction };
    try {
      const pid = launch('schtasks', ['/Run', '/TN', il.DEFAULT_TASK_NAME]);
      heartbeat(`[handover] schtasks /Run 已发起（pid=${pid}）`);
      return { go: true, via: 'task' };
    } catch (e) {
      heartbeat(`[handover] schtasks /Run 发起失败：${e.message}`);
      return { go: false, via: 'task', error: e.message };
    }
  }

  function armExitAfter(sec) {
    if (!(Number(sec) > 0)) return;
    setTimeout(() => {
      try { heartbeat(`exit-after ${sec}s → 自退出（自检不杀进程）`); } catch { /* 忽略 */ }
      quitting = true;
      app.quit();
    }, Number(sec) * 1000);
  }

  function armGuiExitHardDeadline(reason) {
    if (hiddenMode || guiExitHardDeadline) return;
    const MS = 8000;
    guiExitHardDeadline = setTimeout(() => {
      try {
        heartbeat(`[让位] ⚠️ 退出路径超过 ${MS} ms 仍未结束（${reason}）→ 强制 process.exit(0) 让出，`
          + '避免把「没有窗口的残留进程」留在进程表里挡住接管');
      } catch { /* 忽略 */ }
      process.exit(0);
    }, MS);
    if (guiExitHardDeadline.unref) guiExitHardDeadline.unref();
  }

  function clearLeftoverMarkerOnGuiStart() {
    if (hiddenMode) return;
    const leftover = readGuiQuittingMarker();
    if (leftover) {
      try {
        fs.rmSync(guiQuittingMarkerPath(), { force: true });
        heartbeat(`[让位] 启动时清掉遗留的「正在退出」标记（pid=${leftover.pid}，`
          + `${(leftover.ageMs / 1000).toFixed(1)}s 前写的）`);
      } catch { /* 忽略 */ }
    }
  }

  async function probeAndAcquireForHidden() {
    const GUI_PROBE_DEADLINE = Date.now() + GUI_PROBE_TOTAL_MS;
    let gauge = null;
    let probeFailed = null;
    let markerSeen = null;
    let pidChanged = false;
    let round = 0;
    let firstPid = null;

    for (;;) {
      round += 1;
      const probe = probeGuiFn();
      if (!probe.ok) {
        probeFailed = probe.reason;
        heartbeat(`[警告] GUI 探测失败（${probeFailed}）→ 按无 GUI 继续值守；`
          + '风险：若确有 GUI 存活则可能双调度（下轮接管会自愈）');
        gauge = null;
        break;
      }
      if (!probe.gui) {
        if (round > 1) heartbeat(`[让位] 第 ${round} 轮探测已无 GUI → 正常接管`);
        gauge = null;
        break;
      }
      const mk = readGuiQuittingMarker();
      if (mk && !mk.stale) {
        markerSeen = mk;
        heartbeat(`[让位] 读到「GUI 正在退出」标记（pid=${mk.pid}，${(mk.ageMs / 1000).toFixed(1)}s 前写的）`
          + ' → 一次探测即判定它在退场，本实例接管值守');
        gauge = null;
        break;
      }
      if (mk && mk.stale) {
        heartbeat(`[警告] 「正在退出」标记已过期（${(mk.ageMs / 60000).toFixed(1)} 分钟前，pid=${mk.pid}）`
          + ' → 视为崩溃残留，忽略它并继续探测');
      }
      gauge = probe.gui;
      if (firstPid === null) firstPid = probe.gui.pid;
      else if (probe.gui.pid !== firstPid) {
        pidChanged = true;
        heartbeat(`[让位] 窗口内 GUI 的 PID 变了（${firstPid} → ${probe.gui.pid}）`
          + ' → 说明前一个已经真的走了，本实例接管值守');
        gauge = null;
        break;
      }
      if (Date.now() >= GUI_PROBE_DEADLINE) break;
      await sleep(GUI_PROBE_GAP_MS);
    }

    const sawGui = gauge;
    if (markerSeen) {
      heartbeat('[让位] 结论：GUI 已明确声明退出 → 本实例立刻接管（不抢锁、等它释放后拿）');
    } else if (pidChanged) {
      heartbeat('[让位] 结论：窗口内 GUI 换过 PID → 视为前一个已退出，本实例接管');
    } else if (probeFailed) {
      // already logged
    } else if (!sawGui) {
      heartbeat('[让位] 结论：未发现存活 GUI → 本实例接管');
    } else {
      heartbeat(`[让位] ⚠️ 有界重试窗口（${(GUI_PROBE_TOTAL_MS / 1000).toFixed(0)}s）走完，`
        + `**仍探测到 GUI 实例（PID ${sawGui.pid}）但没看到它的退出标记** → `
        + '按「我来值守」处理（宁可多弹一次，也不让没人值守）：'
        + '该 GUI 可能卡在退出路径上；本实例继续拿锁开工。');
      gauge = null;
    }

    if (gauge) {
      heartbeat(`[让位] 探测到存活 GUI 实例（PID ${gauge.pid}，且无退出标记）→ 隐藏让位：`
        + '本实例不抢锁、不开调度，干净退出');
      process.exitCode = 0;
      quitting = true;
      app.quit();
      return false;
    }

    const willServe = !gauge;
    const lockDeadline = willServe ? Date.now() + GUI_LOCK_WAIT_MS : 0;
    let got = await acquireOwnLock('hidden');
    if (!got && willServe) {
      heartbeat(`[让位] 已决定值守但锁还没放开（${markerSeen ? 'GUI 已声明退出' : '窗口内未确认活 GUI'}）`
        + ` → 等它释放（最多 ${(GUI_LOCK_WAIT_MS / 1000).toFixed(0)}s）`);
      while (!got && Date.now() < lockDeadline) {
        await sleep(700);
        got = await acquireOwnLock('hidden');
      }
    }
    if (!got) {
      const why = willServe
        ? `已决定值守，但锁在 ${(GUI_LOCK_WAIT_MS / 1000).toFixed(0)}s 内仍被占着 → 疑似卡死的残留进程`
        : '已有存活 GUI 持锁（正常让位）';
      heartbeat(`[让位] hidden 拿不到锁（${why}）→ 本实例退出（不产生第二条 tick 流）`);
      process.exitCode = willServe ? 1 : 0;
      if (willServe) {
        heartbeat('[让位] 本次以退出码 1 结束（异常路径）→ 期望计划任务 RestartOnFailure 重试；'
          + '若僵尸仍占锁，看门狗会在心跳陈旧后兜底');
      }
      quitting = true;
      app.quit();
      return false;
    }
    return true;
  }

  function handleBeforeQuit({ onStopLoop, onStopFocus, onCloseDbs }) {
    onStopLoop();
    onStopFocus();
    if (onCloseDbs) onCloseDbs();

    if (!hiddenMode) writeGuiQuittingMarker(respawned ? 'handover-quit' : 'user-quit');
    if (!hiddenMode && lockAcquired && !respawned && !trayQuitRequested) {
      respawned = true;
      heartbeat('[handover] GUI 退出 → 释放锁并把隐藏实例拉回来（⑥）');
      il.killHolder(lockChild);
      lockChild = null;
      lockAcquired = false;
      try { respawnHidden(); } catch (e) { heartbeat(`[handover] 重拉异常：${e.message}`); }
    }

    armGuiExitHardDeadline('before-quit');

    const QUIT_DELAY_MS = Number(flags['quit-delay-ms']) > 0 ? Number(flags['quit-delay-ms']) : 0;
    if (QUIT_DELAY_MS > 0 && !hiddenMode) {
      const t0 = Date.now();
      heartbeat(`[自检] --quit-delay-ms=${QUIT_DELAY_MS}：故意拖长退出路径，复现"残留进程"`);
      while (Date.now() - t0 < QUIT_DELAY_MS) {
        spawnSyncSleep(200);
      }
      heartbeat(`[自检] --quit-delay-ms 结束（拖了 ${((Date.now() - t0) / 1000).toFixed(1)}s）→ 继续退出`);
    }
  }

  return {
    setProbeGuiFn,
    acquireOwnLock,
    takeoverFromHidden,
    watchExitSignal,
    armExitAfter,
    clearLeftoverMarkerOnGuiStart,
    probeAndAcquireForHidden,
    handleBeforeQuit,
    markQuitting: () => { quitting = true; },
    markTrayQuit: () => { trayQuitRequested = true; quitting = true; },
  };
}

module.exports = { createLifecycleController };

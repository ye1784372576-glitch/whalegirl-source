'use strict';

/* ===========================================================================
   tray.js —— 托盘计时器（**不抢焦点**）
   ===========================================================================
   用户的明确要求：「不抢占焦点的托盘计时器」。
   在 Windows 上，"抢焦点"最典型的来源是：点托盘图标 → 把主窗 show+focus。
   这里刻意不那么做：

     · 左键 / 右键点图标 → 只弹**菜单**（popUpContextMenu 不激活任何窗口）；
     · 菜单里每一条计时动作（开始 / 暂停 / 继续 / 结束）都**只碰主进程状态**，
       不 show / 不 focus 主窗；
     · 唯一的"打开小督"是一个**显式菜单项** —— 用户主动要求才升窗（那时抢焦点是期望行为）；
     · 完成只发系统通知（Notification 不抢焦点），不弹窗。

   图标：轻蓝环 + 金色进度弧，每 25% 一档（5 张预渲染），一眼能看出还剩多少。
   菜单第一行显示 mm:ss 倒计时；菜单每次刷新都重建（Electron 菜单不支持原地改文本）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { Tray, Menu, nativeImage, Notification } = require('electron');

function mmss(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function loadIcon(name) {
  try {
    const brandDir = path.join(__dirname, 'assets', 'brand');
    const scales = [
      { scaleFactor: 1.0, file: `${name}.png`, size: 16 },
      { scaleFactor: 1.5, file: `${name}@1.5x.png`, size: 24 },
      { scaleFactor: 2.0, file: `${name}@2x.png`, size: 32 },
      { scaleFactor: 3.0, file: `${name}@3x.png`, size: 48 },
    ];
    const img = nativeImage.createEmpty();
    let count = 0;
    for (const sc of scales) {
      const p = path.join(brandDir, sc.file);
      if (fs.existsSync(p)) {
        img.addRepresentation({
          scaleFactor: sc.scaleFactor,
          width: sc.size,
          height: sc.size,
          buffer: fs.readFileSync(p),
        });
        count += 1;
      }
    }
    if (count > 0 && !img.isEmpty()) return img;
    const fallback = nativeImage.createFromPath(path.join(brandDir, `${name}.png`));
    return fallback.isEmpty() ? null : fallback;
  } catch { return null; }
}

/**
 * @param {object} opts
 * @param {import('./focus-timer').FocusTimer} opts.timer
 * @param {()=>void} opts.openMain
 * @param {()=>void} [opts.onQuit] 真正退出整个程序（托盘菜单的「退出小督」）
 * @param {(msg:string)=>void} [opts.log]
 * @param {string} [opts.appName]
 */
function createTray({ timer, usageTracker = null, openMain, onQuit = null, log = () => {}, appName = '小督' }) {
  const idleIcon = loadIcon('tray-idle');
  const runIcons = [0, 1, 2, 3, 4].map((i) => loadIcon(`tray-run-${i}`)).filter(Boolean);
  const iconsLoaded = !!idleIcon && runIcons.length === 5;
  if (!iconsLoaded) log('[tray] 图标缺失 → 托盘图标可能显示为空（文字/菜单仍可用）');

  const tray = new Tray(idleIcon || nativeImage.createEmpty());
  tray.setToolTip(`${appName} · 待开始`);
  let lastText = '';
  let lastMenu = null;
  let lastTip = '';
  let lastIconKey = null;
  let lastMenuSig = null;
  let destroyed = false;
  let dumpDone = false;

  const phaseLabel = (phase) => (phase === 'focus' ? '专注' : phase === 'shortBreak' ? '短休息' : '长休息');

  function iconKeyOf(s) {
    if (s.status === 'idle') return 'idle';
    const frac = s.durationMs > 0 ? Math.min(0.999, s.elapsedMs / s.durationMs) : 0;
    return `run-${Math.min(4, Math.floor(frac * 5))}`;
  }

  function pickIcon(s) {
    if (!iconsLoaded) return idleIcon || nativeImage.createEmpty();
    if (s.status === 'idle') return idleIcon;
    const frac = s.durationMs > 0 ? Math.min(0.999, s.elapsedMs / s.durationMs) : 0;
    return runIcons[Math.min(4, Math.floor(frac * 5))] || idleIcon;
  }

  function titleLine(s) {
    if (s.status === 'running') return `${phaseLabel(s.phase)}中 · ${mmss(s.remainingMs)}`;
    if (s.status === 'paused') return `已暂停 · 剩 ${mmss(s.remainingMs)}`;
    return '待开始';
  }

  function tooltipOf(s) {
    const bits = [appName];
    if (s.status === 'running') {
      bits.push(`${phaseLabel(s.phase)}中 ${mmss(s.remainingMs)}`);
      if (s.taskTitle) bits.push(s.taskTitle);
    } else if (s.status === 'paused') {
      bits.push(`已暂停 剩 ${mmss(s.remainingMs)}`);
    } else {
      bits.push(`待开始 · 今日 ${s.today ? s.today.pomodoros : 0} 个番茄`);
    }
    return bits.join(' · ').slice(0, 120);
  }

  const call = (fn) => () => {
    try { fn(); } catch (e) { log(`[tray] 动作失败：${e.message}`); }
  };

  function buildMenu(s) {
    const items = [];
    items.push({ label: titleLine(s), enabled: false });
    if (s.taskTitle) items.push({ label: `任务：${s.taskTitle}`, enabled: false });
    items.push({ type: 'separator' });

    if (s.status === 'idle') {
      // 休息阶段 → 直接给"开始休息"；否则给专注时长
      if (s.phase === 'shortBreak' || s.phase === 'longBreak') {
        const mins = s.phase === 'shortBreak' ? s.phaseMinutes.shortBreak : s.phaseMinutes.longBreak;
        items.push({ label: `开始休息 ${mins} 分钟`, click: call(() => timer.start({ phase: s.phase })) });
        items.push({ label: '跳过休息，回到专注', click: call(() => timer.skipToFocus()) });
        items.push({ label: '直接开始专注…', submenu: focusSubmenu() });
      } else {
        items.push({ label: `开始专注 ${s.minutes} 分钟`, click: call(() => timer.start({ minutes: s.minutes })) });
        items.push({ label: '换一个时长', submenu: focusSubmenu() });
      }
    } else if (s.status === 'running') {
      items.push({ label: '暂停', click: call(() => timer.pause()) });
      items.push({ label: '结束本轮', click: call(() => timer.stop()) });
    } else if (s.status === 'paused') {
      items.push({ label: '继续', click: call(() => timer.resume()) });
      items.push({ label: '结束本轮', click: call(() => timer.stop()) });
    }

    items.push({ type: 'separator' });
    if (usageTracker) {
      const us = usageTracker.status();
      items.push({
        label: us.paused ? '用机统计：已暂停（点此恢复）' : '用机统计：采集中（点此暂停）',
        click: call(() => usageTracker.togglePause()),
      });
    }
    items.push({ label: '打开小督', click: call(() => openMain()) });
    // ⚠️ 必须有「退出小督」：本程序是 frame:false 的**无边框**窗口，
    //    标题栏那颗关闭按钮在窗口里；但用户常从**托盘**进来（托盘是常驻入口），
    //    而托盘菜单原来只有计时动作 + 「打开小督」——**没有任何退出路径**。
    //    2026-11-21 用户报「点开托盘，小督没有关闭按钮」就是这个：
    //    无边框窗口 + 托盘菜单无退出项 = 想关的时候找不到门。
    //    ⇒ 托盘作为常驻入口，必须自带一个显式的退出项。
    items.push({ label: '退出小督', click: call(() => { if (onQuit) onQuit(); }) });
    return Menu.buildFromTemplate(items);
  }

  function focusSubmenu() {
    return [15, 25, 45, 60].map((m) => ({
      label: `${m} 分钟`,
      click: call(() => timer.start({ minutes: m })),
    }));
  }

  function refresh() {
    if (destroyed || !tray || tray.isDestroyed()) return;
    let s;
    try { s = timer.status(); } catch (e) { log(`[tray] 读状态失败：${e.message}`); return; }

    const iconKey = iconKeyOf(s);
    if (iconKey !== lastIconKey) {
      lastIconKey = iconKey;
      tray.setImage(pickIcon(s));
    }

    const tip = tooltipOf(s);
    if (tip !== lastTip) {
      lastTip = tip;
      tray.setToolTip(tip);
    }

    // 仅在状态、分钟/秒数或关联任务真正发生变化时才重建原生菜单（idle 时零重建）
    const timeKey = s.status === 'idle'
      ? `${s.minutes}:${s.phaseMinutes ? s.phaseMinutes.shortBreak : 5}:${s.phaseMinutes ? s.phaseMinutes.longBreak : 15}`
      : mmss(s.remainingMs);
    const us = usageTracker ? usageTracker.status() : null;
    const menuSig = `${s.status}|${s.phase}|${timeKey}|${s.taskTitle || ''}|${us ? (us.paused ? 'P' : 'R') : 'N'}`;
    if (menuSig !== lastMenuSig) {
      lastMenuSig = menuSig;
      lastText = titleLine(s);
      lastMenu = buildMenu(s);
      tray.setContextMenu(lastMenu);
    }

    if (process.env.WG_TRAY_DUMP === '1' && !dumpDone && lastMenu) {
      dumpDone = true;
      try { log('[tray] 菜单项=' + JSON.stringify(lastMenu.items.map((it) => it.label || '[' + it.type + ']'))); } catch { /* ignore */ }
    }
  }

  // 点图标 = 弹菜单（不激活主窗）。左右键一样：不给"点了图标就把窗口拽到前台"的机会。
  tray.on('click', () => { try { tray.popUpContextMenu(); } catch { /* 忽略 */ } });
  tray.on('right-click', () => { try { tray.popUpContextMenu(); } catch { /* 忽略 */ } });
  // 双击常被误触，也不升窗（用户要开窗时走菜单里那一条明确的"打开小督"）。
  tray.on('double-click', () => { try { tray.popUpContextMenu(); } catch { /* 忽略 */ } });

  refresh();
  const tick = setInterval(refresh, 1000);
  if (tick && typeof tick.unref === 'function') tick.unref();

  function notifyFinish(info) {
    try {
      const phase = info && info.phase === 'focus' ? '专注' : '休息';
      const body = info && info.wrote
        ? `${info.minutes} 分钟${info.taskTitle ? ' · ' + info.taskTitle : ''}，已记入统计`
        : `${info.minutes} 分钟${info.taskTitle ? ' · ' + info.taskTitle : ''}（未开启写入，本轮未记入统计）`;
      new Notification({
        title: `${phase}完成`,
        body,
        silent: false,
        timeoutType: 'default',
      }).show();
    } catch (e) {
      log(`[tray] 通知失败：${e.message}`);
    }
  }

  function destroy() {
    destroyed = true;
    clearInterval(tick);
    try { if (tray && !tray.isDestroyed()) tray.destroy(); } catch { /* 忽略 */ }
  }

  return {
    tray, refresh, destroy, notifyFinish,
    /* 自检专用：菜单是自绘之外的系统 UI，无法用截图断言；这里给出可机读的入口。 */
    menuLabels: () => (lastMenu ? lastMenu.items.map((it) => it.label || `[${it.type}]`) : []),
    tooltip: () => lastTip,
    clickByLabel: (label) => {
      if (!lastMenu) return false;
      const it = lastMenu.items.find((x) => x.label === label);
      if (!it || typeof it.click !== 'function') return false;
      it.click();
      return true;
    },
    iconSize: () => { try { return tray.getBounds(); } catch { return null; } },
  };
}

module.exports = { createTray, mmss };

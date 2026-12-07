'use strict';
/* ===========================================================================
   fullscreen.js —— 全屏进出（F11 / 标题栏按钮 / Esc）
   ===========================================================================
   为什么不 import electron：全屏的对错全在**真实窗口矩形**上（用户明确要求：
   别断言"我调用了 setFullScreen"，要用 `getBounds()` 跟显示器矩形对拍），
   所以它必须能被单测喂假窗口。

   🔴 本项目最重要的一条实测结论（踩了很久才定位）：
   **`BrowserWindow.isFullScreen()` 在这套窗口配置（`frame:false` + `transparent:true`）
   上是不可信的。** 运行期 `setFullScreen(true)` 会让 `getBounds()` 真的变成显示器大小
   （实测 1708×1068，覆盖 1707×1067 的显示器），但 `isFullScreen()` 一直返回 `false`。
   ⇒ **一切判断都改用几何**：`covering()`（矩形是否盖住显示器）。
   这不是"绕开一个不方便的 API"，而是"用一个会说谎的布尔当判据本来就不对"；
   而且如果拿它当判据，`exit()` 会认为自己没在全屏 → **用户被困在全屏里出不来**，
   正是无边框窗口最危险的失败模式。

   设计取舍：
   · **退出入口常驻可见**：`frame:false` 没有系统按钮，出口被布局吃掉就只能杀进程。
     所以进出用**同一颗标题栏按钮**（图标/title 切换），另加 F11 与 Esc，共三条出口；
     渲染层的"是否全屏"样式也一律以几何判据为准（按钮必须跟着真实状态变）。
   · **全屏状态不持久化**：不写 settings/localStorage。崩溃/重启后一律回窗口态 ——
     否则在全屏下崩一次，重开还是全屏又找不到出口，就成了死循环。
   · 铺满**窗口当前所在显示器**（`getDisplayMatching`），不是主显示器（多屏不该甩屏）。
   · 退出还原到**进入前实测的那个矩形**；若从"启动即全屏"退出，则回到默认窗口大小，
     并居中 —— 保证任何情况下都有一条能出来的路。
   =========================================================================== */

/**
 * @param {object} deps
 * @param {() => object|null} deps.getWindow 当前 BrowserWindow（可能为 null）
 * @param {() => object|null} deps.getDisplayOf 该窗口所在显示器（或主显示器）
 * @param {(msg:string)=>void} [deps.log] 记录（main.js 传 heartbeat）
 * @param {{width:number,height:number}} [deps.defaultWindowSize] 兜底的窗口态尺寸
 */
function createFullScreenController(deps) {
  const getWindow = deps.getWindow;
  const getDisplayOf = deps.getDisplayOf || (() => null);
  const log = deps.log || (() => {});
  const defW = (deps.defaultWindowSize && deps.defaultWindowSize.width) || 940;
  const defH = (deps.defaultWindowSize && deps.defaultWindowSize.height) || 620;
  let preBounds = null;

  const dispRect = () => { const d = getDisplayOf(); return d ? d.bounds : null; };

  /** **几何判据**：窗口矩形是否盖住整个显示器（容差 3px，覆盖 1708 对 1707 这种取整差） */
  function covering(tol = 3) {
    const w = getWindow();
    const d = dispRect();
    if (!w || !d) return false;
    const b = w.getBounds();
    return Math.abs(b.x - d.x) <= tol && Math.abs(b.y - d.y) <= tol
      && Math.abs(b.width - d.width) <= tol && Math.abs(b.height - d.height) <= tol;
  }

  function snapshot() {
    const w = getWindow();
    const d = getDisplayOf();
    let flags = null;
    try {
      flags = w ? {
        isFullScreen: w.isFullScreen(),
        isMaximized: w.isMaximized(),
        isMinimized: w.isMinimized(),
        isVisible: w.isVisible(),
      } : null;
    } catch { /* 忽略 */ }
    return {
      // ⚠️ `fullscreen` 用**几何判据**，不是 `isFullScreen()`（见文件头：那个会说谎）
      fullscreen: covering(),
      flagIsFullScreen: w ? (flags && flags.isFullScreen) : null,
      bounds: w ? w.getBounds() : null,
      flags,
      display: d ? { bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor } : null,
      preFullScreenBounds: preBounds,
    };
  }

  function enter() {
    const w = getWindow();
    if (!w) return false;
    if (!covering()) {
      try {
        const d = getDisplayOf();
        // ⚠️ 顺序：**先摆 geo、再进全屏**。反过来实测会让 Electron 立刻退出全屏
        //    （心跳打了"进入全屏"，但矩形还是原样）。
        if (d) w.setBounds(d.bounds);
        w.setFullScreen(true);
        log(`[fullscreen] 进入全屏（几何判据=${covering()}，显示器 ${d ? `${d.bounds.width}x${d.bounds.height}` : '?'}）`);
      } catch (e) {
        log(`[fullscreen] 进入全屏失败：${e.message}`);
        return false;
      }
    }
    return covering();
  }

  function exit() {
    const w = getWindow();
    if (!w) return false;
    if (covering()) {
      // 先退出"真全屏"（对非透明窗口有效）；对透明窗口它可能是空操作，无所谓
      try { w.setFullScreen(false); } catch { /* 忽略 */ }
      // ⚠️ 关键：**还原矩形必须无条件做**。若只依赖 `isFullScreen()` 判断，
      //    透明窗口上永远为 false → 我们压根不会走到这里 → **用户被困在全屏**。
      const target = preBounds || (() => {
        const d = dispRect();
        return d ? {
          x: Math.round(d.x + (d.width - defW) / 2),
          y: Math.round(d.y + (d.height - defH) / 2),
          width: defW, height: defH,
        } : { width: defW, height: defH };
      })();
      try { w.setBounds(target); } catch { /* 忽略 */ }
      log(`[fullscreen] 退出全屏（还原到 ${target.width}x${target.height}，几何判据=${covering()}）`);
    }
    return covering();
  }

  function toggle() {
    const w = getWindow();
    if (!w) return { fullscreen: false };
    if (covering()) { exit(); return snapshot(); }
    if (!preBounds) preBounds = w.getBounds();   // 记下"进入前"的矩形
    enter();
    return snapshot();
  }

  /** 把状态**主动推**给渲染层（渲染层存一份同步可读的真相；Promise 无法被探针序列化） */
  function push() {
    const w = getWindow();
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return;
    try { w.webContents.send('win:fullscreen-changed', snapshot()); } catch { /* 未 ready */ }
  }

  /** 注册 IPC（**必须在任何早退分支之前调用**，否则探针会拿到"未注册"） */
  function register(ipcMain) {
    ipcMain.handle('win:fullscreen-toggle', toggle);
    ipcMain.handle('win:fullscreen-exit', () => { exit(); return snapshot(); });
    ipcMain.handle('win:fullscreen-state', snapshot);
    // 自检用：直接摆矩形（验"多尺寸"与"退出还原"时方便）
    ipcMain.handle('win:set-bounds', (_e, x, y, w2, h2) => {
      const win2 = getWindow();
      if (!win2) return null;
      win2.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(w2), height: Math.round(h2) });
      return snapshot();
    });
  }

  return {
    register, toggle, enter, exit, push, snapshot, covering, isFullScreen: covering,
    get preFullScreenBounds() { return preBounds; },
    setPreBounds(b) { preBounds = b; },
  };
}

module.exports = { createFullScreenController };

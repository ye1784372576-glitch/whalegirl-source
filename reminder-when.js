'use strict';

/* ===========================================================================
   时间轴「已过 / 未到」判定 —— **单一事实源**
   ===========================================================================
   为什么单独成文件：
     · 渲染层（`renderer/app.js`）要按它给每一行打 `is-past / is-next / is-future`；
     · 它是**有边界条件**的逻辑（比较的是"分钟数"，跨午夜时阈值是 0），
       必须有单测兜住，所以做成**双环境模块**（浏览器挂 `window.WGWhen`，
       Node 下 `module.exports`）——渲染层没有 require，不能直接共用 CJS。
   口径（与 main 侧 `nextReminder()` 完全一致，阈值由它显式给出）：
     · 今天还有没到的 → `nextFromMinutes` = 那条的分钟数
         `t <  阈值` → past（已过）
         `t === 阈值` → next（下一条）
         `t >  阈值` → future（未到）
     · 今天全过完     → `nextFromMinutes` = **null**（`NO_MORE_TODAY`）
         → 今天所有时间**全部算 past**。语义正确：它们都在"未来 24 小时"之外。
     · 阈值缺失（旧构建/拿不到数）→ 返回 'unknown'（样式上不做已过/未到区分，
       但**绝不猜**，免得把"还没到"画成"已过"）。

   ⚠️ 踩过的坑（自检抓到的真实设计错误）：
      最早用 `0` 当"今天全过完"的哨兵值 → 但 **`00:00` 的分钟数本来就是 0**，
      于是"00:00 那条"被判成 `next`（下一条）、`23:59` 被判成 `future`（未到）——
      **整个列表的已过/未到正好画反**。哨兵值绝不能落进合法值域里，所以改用 `null`。
   =========================================================================== */

/** "今天没有更晚的提醒了"——显式哨兵，不占用任何合法分钟数 */
const NO_MORE_TODAY = null;

function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm == null ? '' : hhmm).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/**
 * @param {string} timeStr 'HH:MM'
 * @param {number|null} nextFromMinutes 分界阈值；null = 今天全过完（全部已过）
 * @returns {'past'|'next'|'future'|'unknown'}
 */
function whenOf(timeStr, nextFromMinutes) {
  const mine = toMinutes(timeStr);
  if (mine === null) return 'unknown';
  // 显式判 null：调用方"知道今天没有下一条了" → 全部已过。
  // （undefined / NaN 才走 unknown —— 那是"调用方没给"，与"确实没有了"是两回事。）
  if (nextFromMinutes === NO_MORE_TODAY) return 'past';
  if (!Number.isFinite(nextFromMinutes)) return 'unknown';
  if (mine < nextFromMinutes) return 'past';
  if (mine === nextFromMinutes) return 'next';
  return 'future';
}

/** 阈值缺失时渲染层用它兜底：取"最晚那条 + 1"，让最后一条成为「下一条」。 */
function fallbackThreshold(times) {
  const mins = (times || []).map(toMinutes).filter((x) => x !== null);
  if (!mins.length) return null;
  return Math.max(...mins) + 1;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { whenOf, toMinutes, fallbackThreshold, NO_MORE_TODAY };
}
if (typeof window !== 'undefined') {
  window.WGWhen = { whenOf, toMinutes, fallbackThreshold, NO_MORE_TODAY };
}

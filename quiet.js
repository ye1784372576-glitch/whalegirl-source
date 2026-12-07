'use strict';

/* ===========================================================================
   免打扰（静音）状态 —— **单一事实源**，主进程与渲染层共用
   ===========================================================================
   为什么做成双环境模块（浏览器挂 `window.WGQuiet` / Node 可 `require`）：
     · 判定必须在**主进程的 fire 路径上**（否则渲染层关了、主窗没了，静音就失效）；
     · 开关在**主窗**里（用户没选托盘图标，所以不做托盘）。
     两边都必须用同一套计算，否则"界面说到 21:00、实际到 20:00"这种错最难查。

   存哪（取舍）：**应用自己的本地状态**（渲染层的 localStorage，键 `wg.quiet`），
   **不写真库**。理由：
     · 静音是**本机会话级**的偏好，不是学习数据 —— 不该污染真库（真库只读是红线）；
     · 真库里没有合适的表（`settings` 只有 2 行、且是 WPF 线的键；混进去等于两条线抢同一张表）；
     · localStorage 随 `--fresh`/清缓存会被清掉 —— 这**可接受**：静音是"现在这一小时"的事，
       被清掉=恢复提醒，比"被清掉=永远静音"安全得多（失败方向必须是"多提醒"）。

   口径：
     · `until` 是**绝对时间戳（ms）**；`until <= now` 即视为未静音（**到点自动恢复**，
       不需要任何定时器 —— 到点那一刻的判定天然返回 false）。
     · "到今晚" = 今天本地 23:59:59.999；**跨天时它自然失效**：
       00:01 时 `until` 已是过去 → 未静音。这正是"到今晚"该有的语义，不需要额外处理。
     · 静音期间 **snooze 照常计算**（snooze 到点时若仍在静音，同样只记心跳不弹窗；
       静音结束后那条提醒不会补弹 —— 补弹更烦人，且"已过"语义上也不该弹）。
     · 静音期间调度**照常判定 due**（照常去重、照常写 `fire=due` 心跳，只是不建窗）。
   =========================================================================== */

const KEY = 'wg.quiet';

/** 本地今天 23:59:59.999 的时间戳 */
function endOfToday(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
  return d.getTime();
}

/**
 * 归一化一份静音状态。
 * @param {object|null} raw {until:number, reason?:string}
 * @param {Date} now
 * @returns {{active:boolean, until:number|null, reason:string|null, remainingMs:number}}
 */
function normalize(raw, now = new Date()) {
  const t = now.getTime();
  const until = raw && Number.isFinite(raw.until) ? raw.until : null;
  if (until === null || until <= t) {
    return { active: false, until: null, reason: null, remainingMs: 0 };
  }
  return { active: true, until, reason: (raw && raw.reason) || 'manual', remainingMs: until - t };
}

/** 'HH:mm'（本地）—— 恢复时刻，给界面显示"到 HH:mm 恢复"。 */
function untilLabel(state) {
  if (!state || !state.active || !state.until) return null;
  const d = new Date(state.until);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 三档选项的 until 值。 */
function preset(kind, now = new Date()) {
  if (kind === 'hour') return { until: now.getTime() + 60 * 60 * 1000, reason: 'hour' };
  if (kind === 'tonight') return { until: endOfToday(now), reason: 'tonight' };
  return null; // cancel
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { KEY, normalize, untilLabel, preset, endOfToday };
}
if (typeof window !== 'undefined') {
  window.WGQuiet = {
    KEY, normalize, untilLabel, preset, endOfToday,
    /** 读本地状态并归一化 */
    read(now = new Date()) {
      try { return normalize(JSON.parse(localStorage.getItem(KEY) || 'null'), now); }
      catch { return normalize(null, now); }
    },
    /** 写（kind='hour'|'tonight'|'cancel'） */
    write(kind, now = new Date()) {
      const p = preset(kind, now);
      try {
        if (!p) localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, JSON.stringify(p));
      } catch { /* 存储不可用就当没设，宁可多提醒 */ }
      return normalize(p, now);
    },
  };
}

'use strict';

/* ===========================================================================
   提醒调度（阶段 3 骨架 · 纯逻辑、可单测，不依赖 Electron / 不碰库）
   ===========================================================================
   对齐 WPF 线 UI\ReminderLoop.cs + 其 ReminderScheduleState 的口径：
     · 20 秒轮询一次，但**判定单位是「分钟」**（HH:MM）
     · 「本分钟已触发集合」防止同一分钟重复弹
     · snooze：弹窗选了「稍后」→ 到点后再弹；「确认」→ 解除 snooze
   这里只做「给一个时间点，该不该触发」的判断，弹窗/写库都在外面。

   为什么单独成模块：原逻辑长在 DispatcherTimer 的 tick 里，只能靠起整个 WPF
   程序来验。抽出来之后可以喂时间点直接断言（见 scripts\scheduler-selfcheck.js）。
   =========================================================================== */

/** 'HH:MM' → 当天分钟数；非法返回 null。 */
function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** Date → 'YYYY-MM-DD'（本地日）。 */
function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Date → 'HH:MM'（本地），分钟级。 */
function minuteKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ===========================================================================
   去重状态（**住在调度器之外**）
   ===========================================================================
   ⚠️ 事故（线上 20:00，同一个提醒弹了两次）：
     · main.js 每 15 跳（约 5 分钟）`sched = new ReminderScheduler(...)` 重建一次；
     · 而 `_fired` 原来**是实例状态** —— `new` 一下就清空了；
     · 容差 toleranceMinutes=1，20:00 那条在 20:01 仍算"到点"；
     · 于是 `tick#42 fire=due(20:00)` → 80 秒后 `tick#46`（正好是重建 tick）
       → 新实例 `_fired` 是空的 → **又弹一次**。
     算术完全对得上：`46 % 15 === 1` 正是重建 tick。
     影响面：重建落在容差窗口内就会重弹 → 约每 5 次提醒有 1 次弹两下（≈20%），
     而 12:00/18:00/19:00 没犯纯粹是 **tick 相位恰好躲开**。

   一句话根因：**状态不该住在会被重建的对象里。**
   所以这里把状态抽成独立的 `ScheduleState`，由 main 持有、跨重建复用；
   调度器只**引用**它，重建时状态毫发无损。snooze 同理 —— 住在这里之后，
   重建也不会把"用户选了稍后"这件事弄丢。
   =========================================================================== */

/** 造一份去重状态。跨重建复用同一个对象即可。 */
function createScheduleState() {
  return {
    fired: new Set(),          // 'YYYY-MM-DD T# <id>' —— 一条提醒当天只弹一次
    firedOrder: [],            // 只保留最近 N 条，跨天自然失效（键里含日期）
    snooze: null,              // {id, reminder, time, atMinutes}
    rebuildCount: 0,           // 重建过几次（自检/心跳可读，便于对账）
  };
}

class ReminderScheduler {
  /**
   * @param {object[]} reminders  [{id,time,label,enabled}]
   * @param {object}   opts       {toleranceMinutes=0, state}
   *   `state` 传外部持有的 `createScheduleState()` 结果 → **去重状态活过重建**。
   *   不传（自检/单次用）就自己造一份，行为与以前一样。
   */
  constructor(reminders = [], opts = {}) {
    this.setReminders(reminders);
    this.toleranceMinutes = Number(opts.toleranceMinutes) || 0;
    // ⚠️ 关键：状态来自外部，`new` 不再等于"清空去重记录"
    this.state = opts.state || createScheduleState();
    // 兼容旧字段名（自检与快照读的是 _fired/_snoozeUntil）
    this._fired = this.state.fired;
    this._firedOrder = this.state.firedOrder;
    this._log = [];
  }

  setReminders(reminders) {
    this.reminders = (reminders || []).filter((r) => r && r.time != null);
  }

  /** snooze 状态的读写口（代理到外部状态，保证跨重建） */
  get _snoozeUntil() { return this.state.snooze; }
  set _snoozeUntil(v) { this.state.snooze = v; }

  /** 已启用且在容差窗口内的提醒里，取时间最晚的一条（对齐 WPF 的最近一条语义）。 */
  _candidates(nowMin) {
    const out = [];
    for (const r of this.reminders) {
      if (r.enabled !== undefined && r.enabled !== 1 && r.enabled !== true) continue;
      const mins = toMinutes(r.time);
      if (mins === null) continue;
      const diff = nowMin - mins;
      if (diff < 0) continue;                       // 还没到点
      if (diff > this.toleranceMinutes) continue;   // 已过期太久
      out.push({ reminder: r, mins, diff });
    }
    return out.sort((a, b) => b.mins - a.mins);
  }

  /**
   * 判定某一时刻该不该触发。
   * @returns {{fire:boolean, reason?:'snooze'|'due', reminder?:object,
   *            timeKey?:string, key?:string, minuteKey?:string, nowMinutes?:number,
   *            snoozeUntil?:string, detail?:string}}
   */
  shouldFire(now = new Date()) {
    const day = dayKey(now);
    const nowMin = now.getHours() * 60 + now.getMinutes();

    // ① snooze 优先：到点了就弹它原来那条。
    //    ⚠️ snooze 用的是**独立**的已完成集合：普通去重键是「日期+提醒id」，
    //    如果 snooze 也用它，那么同一条提醒「到点弹过 → 选稍后 → 到 snooze 点」
    //    会被自己的记录挡住（实测踩到）。snooze 的闸门是它自己的 atMinutes。
    if (this._snoozeUntil && nowMin >= this._snoozeUntil.atMinutes) {
      const rem = this.reminders.find((r) => r.id === this._snoozeUntil.id) || this._snoozeUntil.reminder || null;
      const key = `${day}T#${(rem && rem.id) || '?'}@snooze`;
      const out = { fire: true, reason: 'snooze', reminder: rem, timeKey: this._snoozeUntil.time, key, minuteKey: minuteKey(now), nowMinutes: nowMin };
      this._snoozeUntil = null;                     // 弹过就清，避免反复弹
      return out;
    }

    // ② 正常到点：取容差窗口内**还没弹过**的、时间最晚的一条
    const cands = this._candidates(nowMin).filter((c) => !this._fired.has(this._key(day, now, c.reminder)));
    if (!cands.length) {
      return { fire: false, minuteKey: minuteKey(now), nowMinutes: nowMin, detail: '本分钟无待触发提醒' };
    }
    const hit = cands[0];
    const key = this._key(day, now, hit.reminder);
    this._markFired(key);
    return {
      fire: true, reason: 'due', reminder: hit.reminder, timeKey: hit.reminder.time,
      key, minuteKey: minuteKey(now), nowMinutes: nowMin,
    };
  }

  /**
   * 去重键：**日期 + 提醒 id**（不是「日期+分钟」）。
   *
   * ⚠️ 踩过的坑：最初用 `${day}T${minuteKey}`，于是容差窗口跨越分钟边界时
   * 会**重复弹同一条**。实测（隐藏常驻探针，tolerance=1）：
   *   23:53:06 tick#5 fire=due(23:53)   ← 第一次，正确
   *   23:53:26 tick#6 fire=none 去重
   *   23:53:46 tick#7 fire=none 去重
   *   23:54:06 tick#8 fire=due(23:53)   ← **同一分钟边界之后又弹了一次，错**
   * 改成按 id 去重后：一条提醒当天到点只弹一次，与 tick 落在哪一分钟无关。
   * （snooze 也走这个键：snooze 的语义是「再弹一次」，它自己有独立的 atMinutes 闸门。）
   */
  _key(day, now, reminder) {
    return `${day}T#${(reminder && reminder.id) || '?'}`;
  }

  _markFired(key) {
    if (this._fired.has(key)) return;
    this._fired.add(key);
    this._firedOrder.push(key);
    // 只保留最近 500 条；跨天自然失效（键里含日期）
    if (this._firedOrder.length > 500) {
      const old = this._firedOrder.shift();
      this._fired.delete(old);
    }
  }

  /**
   * 重建调度器：**复用同一份去重状态**，只换提醒列表。
   *
   * 为什么要有这个方法（而不是让 main 直接 `new`）：
   * 线上 20:00 的事故就是 `new ReminderScheduler()` 把 `_fired` 清空导致的。
   * 与其指望每个调用点都记得"要把 state 传进去"，不如**只提供这一个重建入口**，
   * 让"重建"在 API 层面就不可能丢状态。
   * @returns {ReminderScheduler} 同一个实例（原地换列表，状态天然不动）
   */
  rebuild(reminders) {
    this.setReminders(reminders);
    this.state.rebuildCount += 1;
    return this;
  }

  /**
   * 弹窗结论：
   *   confirmed → 认了，清掉 snooze（下次到点照常）
   *   later     → 稍后，snooze 到 afterMinutes 之后
   */
  resolve(action, info = {}, now = new Date(), afterMinutes = 5) {
    if (action === 'confirmed') {
      this._snoozeUntil = null;
      return { action, snoozeUntil: null };
    }
    if (action === 'later') {
      const base = info.nowMinutes != null ? info.nowMinutes : now.getHours() * 60 + now.getMinutes();
      const at = base + afterMinutes;
      this._snoozeUntil = {
        id: info.reminder ? info.reminder.id : null,
        reminder: info.reminder || null,
        time: info.timeKey || null,
        atMinutes: at,
      };
      return { action, snoozeUntil: this._snoozeUntil };
    }
    return { action, snoozeUntil: this._snoozeUntil };
  }

  /** 供自检/心跳读取。 */
  snapshot() {
    return {
      firedCount: this._fired.size,
      snoozeUntil: this._snoozeUntil,
      reminders: this.reminders.length,
      enabled: this.reminders.filter((r) => r.enabled === 1 || r.enabled === true).length,
      toleranceMinutes: this.toleranceMinutes,
      rebuildCount: this.state.rebuildCount,
    };
  }
}

/** 心跳行（把证据写成一行文本，和 WPF 的 heartbeat 格式对齐）。 */
function heartbeatLine(tickNo, now, result, tag = 'hidden') {
  const time = minuteKey(now) + ':' + String(now.getSeconds()).padStart(2, '0');
  const fire = result.fire ? `fire=${result.reason}${result.timeKey ? '(' + result.timeKey + ')' : ''}` : 'fire=none';
  return `${time} tick #${tickNo} ${fire}${result.detail ? ' — ' + result.detail : ''}`;
}

module.exports = { ReminderScheduler, createScheduleState, toMinutes, dayKey, minuteKey, heartbeatLine };

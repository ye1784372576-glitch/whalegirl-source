'use strict';

/* ===========================================================================
   提醒弹窗 · 行为核心（阶段 5b）
   ===========================================================================
   为什么把「行为」与「窗口」分开：
     ① 开发期**绝不允许弹真窗** —— 会与正在值班的 WPF 实例**双重弹窗**；
     ② 行为要能被自动化断言（弹了几次、点了按钮后做了什么、倒计时到点关没关）。
   所以这个模块**不 import electron**：所有副作用（剪贴板 / 打开网页 / 建窗 / 定时器）
   都由调用方注入。测试时注入「干跑」实现并把每次调用记进日志 ——「只记录不弹真窗」。

   行为对齐 WPF/PS：
     · 置顶 + 抢焦点（WPF 弹窗是 TopMost 且主动激活）
     · 两个按钮：「开始计时并关闭」(buttonOpen) / 「稍后」(buttonLater)
     · 点「开始计时并关闭」→ 复制模板到剪贴板 → 打开目标网页 → 起倒计时 → 倒计时结束**自动关窗**
     · 点「稍后」→ snooze（交给 ReminderScheduler 的 resolve('later', ...)）
     · 同一时刻只保留一个弹窗（新的弹出来先把旧的关掉）
   =========================================================================== */

const DEFAULT_OPEN_URL = 'https://chat.deepseek.com/';

/* ===========================================================================
   依赖接口契约（**必须两边都实现**）
   ===========================================================================
   ⚠️ 事故（用户实机："没有倒计时" + "要按好几次才关掉"）：
      `confirmOpen()` 用 `this.d.timer.setInterval` 起 1 秒倒计时节拍；
      干跑依赖 `dryRunDeps()` 有它、自检 20/20 全绿；
      但**真实依赖 `realPopupDeps().timer` 只有 set/clearTimeout** →
      线上调用抛 `this.d.timer.setInterval is not a function`，
      又被 `ipcMain` 回调里的 `.catch()` 吞掉 → **倒计时从未启动、窗口永不自动关**。
      **只测干跑 = 没测真实路径**。
   所以这里把契约写死，并在构造时**立刻校验**：
   缺方法就**当场抛错**（而不是等到某个功能被用户踩到才暴露）。
   =========================================================================== */
const REQUIRED_DEPS = {
  clipboard: ['writeText'],
  shell: ['openExternal'],
  window: ['create', 'show', 'focus', 'setAlwaysOnTop', 'close', 'isDestroyed'],
  timer: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
};
// 可选（有则用，没有就退化为"不推状态/不报事件"）
const OPTIONAL_DEPS = { window: ['notifyState'], top: ['onEvent'] };

/**
 * 校验依赖形状。
 * @returns {string[]} 缺失项（形如 'timer.setInterval'）；空数组 = 合契约
 */
function missingDeps(deps = {}) {
  const missing = [];
  for (const [group, methods] of Object.entries(REQUIRED_DEPS)) {
    const g = deps[group];
    if (!g) { missing.push(group); continue; }
    for (const m of methods) if (typeof g[m] !== 'function') missing.push(`${group}.${m}`);
  }
  return missing;
}

/** 上报模板（复制到剪贴板的默认内容；对齐 PS 里那份模板的思路）。 */
function defaultClipboardTemplate(reminder, timeKey) {
  const label = (reminder && reminder.label) || '提醒';
  return [
    `【${label}】${timeKey || ''}`.trim(),
    '请把目前的学习进度汇报给 DeepSeek：',
    '1) 刚才学了什么',
    '2) 卡在哪里',
    '3) 接下来做什么',
  ].join('\r\n');
}

/**
 * 干跑依赖：什么都不做，只把每次调用记进 log。
 * 自检就用它 —— 这样证据里能明确写出「只记录不弹真窗」。
 */
function dryRunDeps(log) {
  const push = (kind, detail) => log.push({ kind, detail, at: Date.now() });
  let seq = 0;
  const pending = [];                  // 挂起的定时器（自检可手动推进）
  return {
    log,
    pendingTimers: pending,
    /**
     * 自检用：推进挂起的定时器。
     * @param {{includeIntervals?:boolean}} opts
     *   `includeIntervals:false`（默认）只推进**一次性**定时器（倒计时到点那种），
     *   跳过 1 秒节拍（setInterval）。为什么要区分：早期把所有挂起定时器一次全推，
     *   节拍回调也被推了一次 —— 虽然没造成误判，但那不是真实运行时序
     *   （真实里节拍是每秒一次、与到点关窗是两条线）。区分之后自检才能分别验。
     */
    fireTimers(opts = {}) {
      const includeIntervals = opts.includeIntervals === true;
      const due = [];
      const keep = [];
      for (const h of pending) (h.interval && !includeIntervals ? keep : due).push(h);
      pending.length = 0;
      pending.push(...keep);
      for (const h of due) { push('timer.fired', h.ms); h.fn(); }
      return due.length;
    },
    clipboard: { writeText: (t) => push('clipboard.writeText', t) },
    shell: { openExternal: async (u) => { push('shell.openExternal', u); return true; } },
    window: {
      create: (opts) => { const id = ++seq; push('window.create', opts); return { id, closed: false }; },
      show: (w) => push('window.show', w && w.id),
      focus: (w) => push('window.focus', w && w.id),
      setAlwaysOnTop: (w, v) => push('window.setAlwaysOnTop', { id: w && w.id, v }),
      close: (w) => { push('window.close', w && w.id); if (w) w.closed = true; },
      isDestroyed: (w) => !!(w && w.closed),
      // 把卡片状态推给渲染层（按钮态 / 倒计时文案）。
      // 干跑时记下来，自检可以**断言推了什么文本**，而不是只看调用序列。
      notifyState: (w, state) => push('window.notifyState', { id: w && w.id, state }),
      // 清掉倒计时用的 1 秒节拍（真实现里是 clearInterval）
      clearTick: (w) => push('window.clearTick', w && w.id),
    },
    timer: {
      setTimeout: (fn, ms) => { push('timer.setTimeout', ms); const h = { fn, ms }; pending.push(h); return h; },
      clearTimeout: (h) => {
        const i = pending.indexOf(h);
        if (i >= 0) pending.splice(i, 1);
        push('timer.clearTimeout', h && h.ms);
      },
      // 倒计时节拍（1 秒一次，把剩余秒数推给 UI）。
      // 干跑里也挂进 pending，自检可以手动推进"每秒一次"。
      setInterval: (fn, ms) => { push('timer.setInterval', ms); const h = { fn, ms, interval: true }; pending.push(h); return h; },
      clearInterval: (h) => {
        const i = pending.indexOf(h);
        if (i >= 0) pending.splice(i, 1);
        push('timer.clearInterval', h && h.ms);
      },
    },
    // 生命周期回调（心跳用）。不传就什么都不做。
    onEvent: null,
  };
}

class ReminderPopup {
  /**
   * @param {object} deps {clipboard, shell, window, timer}
   * @param {object} opts {openUrl, countdownMs, scheduler, now}
   */
  constructor(deps, opts = {}) {
    // 接口契约当场校验：缺方法就**立刻抛**，别等到用户踩到某个功能才发现
    const missing = missingDeps(deps);
    if (missing.length) {
      throw new Error(`ReminderPopup 依赖缺少方法：${missing.join(', ')}`
        + `（真实依赖与干跑依赖必须实现同一套接口；只测干跑等于没测真实路径）`);
    }
    this.d = deps;
    this.openUrl = opts.openUrl || DEFAULT_OPEN_URL;
    this.countdownMs = Number.isFinite(opts.countdownMs) ? opts.countdownMs : 6000;
    this.scheduler = opts.scheduler || null;
    this.now = opts.now || (() => Date.now());
    this.current = null;          // 当前弹窗句柄
    this.currentInfo = null;      // {timeKey, reminder, texts, reason}
    this.countdownHandle = null;
    this.countdownEndsAt = null;
    this.events = [];             // 行为轨迹（自检断言用）
    // ---- 幂等与可观测（2026-10-10 用户实机反馈后新增）----
    this.confirmed = false;       // 本次弹窗是否已经"确认过"
    this.acted = null;            // 'open' | 'later' | null
    this.tickHandle = null;       // 1 秒节拍（刷新倒计时文案）
    this.tickCount = 0;           // 推过几次倒计时（自检断言"只数一轮"）
    this.closeReason = null;
  }

  _ev(kind, detail) {
    const item = { kind, detail, at: this.now() };
    this.events.push(item);
    // 生命周期回调 → 心跳（可观测性缺口：以前弹窗的一切都不可见，
    // 用户报"要按好几次才关掉"时只能猜）
    try { if (this.d.onEvent) this.d.onEvent(item); } catch { /* 回调出错不能影响弹窗 */ }
    return kind;
  }

  /** 把卡片状态推给渲染层（按钮态 + 倒计时文案）。 */
  _pushState(extra = {}) {
    const remainingMs = this.remainingCountdown();
    const armed = this.countdownEndsAt != null;          // 倒计时是否已经起表
    const state = {
      phase: this.confirmed ? 'confirmed' : (this.acted === 'later' ? 'snoozed' : 'idle'),
      countdown: {
        active: this.confirmed && armed && remainingMs > 0,
        totalMs: this.countdownMs,
        remainingMs,
        remainingSec: Math.ceil(remainingMs / 1000),
        armed,
      },
      buttonOpenDisabled: this.confirmed,
      buttonLaterDisabled: this.confirmed,
      // ⚠️ 未起表时**不许**说"0 秒后自动关闭" —— 那是句假话（倒计时还没开始），
      //    用户看到"0 秒"只会更困惑。起表之前给一句诚实的"正在准备"。
      statusText: this.confirmed
        ? (armed ? `${Math.ceil(remainingMs / 1000)} 秒后自动关闭` : '已确认，正在准备…')
        : (this.acted === 'later' ? '已选稍后，5 分钟后再说' : ''),
      ...extra,
    };
    if (this.current && this.d.window.notifyState) this.d.window.notifyState(this.current, state);
    return state;
  }

  /** 同一时刻只留一个：新弹窗前先关掉旧的。 */
  _closeCurrent(reason) {
    // 先停掉倒计时的两个句柄 —— 否则关窗之后节拍还在跑（自检能抓到"多推了一轮"）
    if (this.countdownHandle) { this.d.timer.clearTimeout(this.countdownHandle); this.countdownHandle = null; }
    if (this.tickHandle) {
      if (this.d.timer.clearInterval) this.d.timer.clearInterval(this.tickHandle);
      else this.d.timer.clearTimeout(this.tickHandle);
      this.tickHandle = null;
    }
    if (this.current && !this.d.window.isDestroyed(this.current)) {
      this.d.window.close(this.current);
      this.closeReason = reason;
      this._ev('popup.closed', { reason, info: this.currentInfo && { timeKey: this.currentInfo.timeKey } });
    }
    this.current = null;
    this.currentInfo = null;
  }

  /**
   * 弹一个提醒。
   * @param {{timeKey:string, reminder:object|null, texts:object, reason:string}} info
   */
  show(info) {
    this._closeCurrent('replaced');          // 只留一个
    // 每次弹出都重置幂等标记 —— 否则"上一次已经确认过"会把这一次也吞掉
    this.confirmed = false;
    this.acted = null;
    this.tickCount = 0;
    this.closeReason = null;
    this.countdownEndsAt = null;
    const w = this.d.window.create({
      width: 452, height: 640, frame: false, transparent: true, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, title: '小督 · 提醒',
      // ⚠️ 文案与 timeKey **必须一起传给 create**。
      // 踩过：这里原先只传窗口尺寸/标志，没传 texts/timeKey ——
      // 于是真实渲染层拿到空文案，卡片渲染出来是兜底值（message 变 "到点了"、
      // hint/footer 变空），看着像"渲染坏了"，其实是**数据没送到**。
      // 教训：`create(opts)` 的 opts 就是渲染层唯一的数据来源，别只把它当窗口参数。
      texts: info.texts || null,
      timeKey: info.timeKey || '',
      reason: info.reason || '',
    });
    this.current = w;
    this.currentInfo = info;
    this.d.window.setAlwaysOnTop(w, true);
    this.d.window.show(w);
    this.d.window.focus(w);                  // 抢焦点，对齐 WPF 的主动激活
    this._ev('popup.shown', { timeKey: info.timeKey, reason: info.reason, alwaysOnTop: true, skippedTaskbar: true });
    this._pushState();                       // 初始状态（按钮可用、无倒计时）
    return w;
  }

  /**
   * 点「开始计时并关闭」：
   *   复制模板 → 打开网页 → 起倒计时 → 倒计时结束自动关窗 → 通知 scheduler 确认
   *
   * ⚠️ **幂等**（用户实机反馈后加的）：23:00 那次心跳里同一分钟内连按了 4 次 `open`。
   *    旧实现每按一次都重跑一遍副作用，其中 `_closeCurrent()` 里的
   *    `clearTimeout(countdownHandle)` 会把倒计时**重置** → 6 秒永远数不完、
   *    窗口一直不关，用户以为"没反应"于是再按 —— 正是"按好几次才关掉"的成因。
   *    现在：**已确认过就直接忽略**，不复制、不开网页、不重置倒计时。
   */
  async confirmOpen(url) {
    // ⚠️ 幂等判定必须在"窗口还在不在"**之前** ——
    //    否则「按了一次 → 窗口已关 → 又按一下」会落到 `no popup` 分支，
    //    报错语义就丢了（自检抓到的真实缺口）。
    if (this.confirmed) {
      this._ev('confirm.ignored', { reason: 'already-confirmed' });
      return { ok: false, reason: 'already-confirmed', idempotent: true };
    }
    if (this.acted === 'later') {
      this._ev('confirm.ignored', { reason: 'already-later' });
      return { ok: false, reason: 'already-later', idempotent: true };
    }
    if (!this.currentInfo) return { ok: false, reason: 'no popup' };
    this.confirmed = true;
    this.acted = 'open';
    const info = this.currentInfo;
    const target = url || this.openUrl;
    // 先把 UI 切到"已确认"，让用户**立刻**看到反馈（哪怕 openExternal 卡住也不影响）
    this._pushState({ justConfirmed: true });
    this._ev('confirm.accepted', { timeKey: info.timeKey, url: target });

    this.d.clipboard.writeText(defaultClipboardTemplate(info.reminder, info.timeKey));
    this._ev('clipboard.copied', { timeKey: info.timeKey });
    try {
      await this.d.shell.openExternal(target);
      this._ev('browser.opened', { url: target });
    } catch (e) {
      this._ev('browser.openFailed', { url: target, error: e.message });
    }
    // 倒计时开始：一次 setTimeout 负责关窗，一个 1 秒 setInterval 负责刷新文案
    this.countdownEndsAt = this.now() + this.countdownMs;
    this.countdownHandle = this.d.timer.setTimeout(() => {
      this._ev('popup.autoClosed', { afterMs: this.countdownMs });
      this._closeCurrent('countdown-done');
    }, this.countdownMs);
    this._ev('countdown.started', { ms: this.countdownMs });
    this.tickHandle = this.d.timer.setInterval(() => {
      this.tickCount += 1;
      const remaining = this.remainingCountdown();
      this._pushState();
      // 别刷屏：只在整秒变化时留一行，且最多记前 2 次 + 最后 1 次
      this._ev('countdown.tick', { remainingSec: Math.ceil(remaining / 1000), n: this.tickCount });
    }, 1000);
    if (this.scheduler) this.scheduler.resolve('confirmed', info, new Date(this.now()));
    return { ok: true, countdownMs: this.countdownMs, url: target };
  }

  /** 点「稍后」：snooze，交给调度器的状态机（不自己算下次时间）。幂等：已确认/已选过就忽略。 */
  later(afterMinutes = 5) {
    // 幂等判定同样在"窗口还在不在"之前（原因见 confirmOpen）
    if (this.confirmed) {
      this._ev('later.ignored', { reason: 'already-confirmed' });
      return { ok: false, reason: 'already-confirmed', idempotent: true };
    }
    if (this.acted === 'later') {
      this._ev('later.ignored', { reason: 'already-later' });
      return { ok: false, reason: 'already-later', idempotent: true };
    }
    if (!this.currentInfo) return { ok: false, reason: 'no popup' };
    this.acted = 'later';
    const info = this.currentInfo;
    const r = this.scheduler
      ? this.scheduler.resolve('later', info, new Date(this.now()), afterMinutes)
      : { snoozeUntil: null };
    this._ev('snooze.set', { afterMinutes, snoozeUntil: r.snoozeUntil });
    // 先给反馈（按钮态 + "5 分钟后再说"），再关窗
    this._pushState({ snoozeAfterMinutes: afterMinutes });
    this._ev('later.accepted', { afterMinutes });
    this._closeCurrent('snoozed');
    return { ok: true, snoozeUntil: r.snoozeUntil };
  }

  /** 用户直接关窗（既没点开始也没点稍后）。 */
  dismiss() {
    this._ev('popup.dismissed', {});
    this._closeCurrent('dismissed');
    return { ok: true };
  }

  /** 倒计时剩余毫秒（给 UI 画进度用）。 */
  remainingCountdown() {
    if (!this.countdownEndsAt) return 0;
    return Math.max(0, this.countdownEndsAt - this.now());
  }
}

module.exports = {
  ReminderPopup, dryRunDeps, defaultClipboardTemplate, DEFAULT_OPEN_URL,
  REQUIRED_DEPS, OPTIONAL_DEPS, missingDeps,
};

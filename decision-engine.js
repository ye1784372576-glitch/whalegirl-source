'use strict';

/* ===========================================================================
   决策引擎：把「观察 → 决策 → 记录」串起来，并且保证**智能体挂了也照常提醒**
   ===========================================================================
   契约：
     · tick(now) 永远返回一个结果，永不抛异常；最差情况是退回固定时间表。
     · 同一条提醒当天只弹一次（复用 reminder-schedule 的去重语义，键=日期+提醒id）。
     · 每次决策都落一行 decision_log（成功也落），否则「进化」不可证明。
     · 观察层拿不到数据时，退化成「只知道时间」——不让 AW 成为单点。

   模式（mode）：
     agent = 问智能体；失败/超时 → 规则兜底（按原时间表发）
     rule  = 不问，直接按原时间表（等价于 v1 行为，用于对照与降级）
     off   = 不判定（交给老的 ReminderScheduler）
   =========================================================================== */

const { normalize } = require('./decision-context');
const { toMinutes, dayKey, minuteKey } = require('./reminder-schedule');
const decisionLog = require('./decision-log');

function createEngine(opts = {}) {
  const {
    dbPath,
    reminders = [],
    agent = null,          // AgentClient
    aw = null,             // aw-source
    mode = 'agent',
    toleranceMinutes = 1,
    allowWrite = false,
    fallbackText = '该汇报学习进度了',
    nowFn = () => Date.now(),
  } = opts;

  const log = dbPath ? decisionLog.open(dbPath, { allowWrite }) : null;
  const fired = new Set();
  const sentByDay = new Map();
  let lastResult = null;
  let lastError = null;

  const dayCount = (day) => sentByDay.get(day) || 0;
  const bumpDay = (day) => sentByDay.set(day, dayCount(day) + 1);

  function pickCandidate(now) {
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const out = [];
    for (const r of reminders) {
      if (r.enabled !== undefined && r.enabled !== 1 && r.enabled !== true) continue;
      const mins = toMinutes(r.time);
      if (mins === null) continue;
      const diff = nowMin - mins;
      if (diff < 0 || diff > toleranceMinutes) continue;
      const key = dayKey(now) + 'T#' + (r.id || '?');
      if (fired.has(key)) continue;
      out.push({ reminder: r, mins, diff, key });
    }
    out.sort((a, b) => b.mins - a.mins);
    return out[0] || null;
  }

  async function tick(now = new Date()) {
    const started = Date.now();
    // 结果回填：每 10 分钟最多试一次；失败/没数据都不影响本跳（异步，不拖慢提醒）
    if (log && log.writable && aw && !backfilling && Date.now() - lastBackfill > 10 * 60000) {
      lastBackfill = Date.now();
      backfilling = true;
      backfill(now.getTime()).catch(() => {}).finally(() => { backfilling = false; });
    }
    const cand = pickCandidate(now);
    if (!cand) return { fire: false, reason: 'no_candidate', minuteKey: minuteKey(now) };
    if (mode === 'off') return { fire: false, reason: 'mode_off', minuteKey: minuteKey(now) };

    const day = dayKey(now);
    const snap = aw ? await aw.snapshot(now.getTime()) : { ok: false, error: 'no_aw' };
    const ctx = normalize({
      at: now.getTime(),
      afk: snap.ok ? snap.afk : 'unknown',
      fgCat: snap.foreground ? snap.foreground.cat : 'unknown',
      reportTodayMin: snap.reportTodayMin || 0,
      lastReportGapMin: snap.lastReportGapMin,
      focusTodayMin: opts.focusTodayMin ? opts.focusTodayMin() : 0,
    }, {
      sentToday: dayCount(day),
      lastResult,
      slotLabel: cand.reminder.label || '',
    });

    let out = null;
    let source = 'rule';
    let error = null;
    let latencyMs = 0;

    if (mode === 'agent' && agent) {
      const r = await agent.decide(ctx);
      latencyMs = r.latencyMs || 0;
      if (r.ok) { out = r.value; source = 'agent'; }
      else { error = r.error; lastError = r.error; }
    }

    // 兜底：智能体没给合格答案 → 按原时间表发（这就是"断网也能提醒"）
    if (!out) {
      out = { send: true, message: cand.reminder.message || fallbackText, nextInMinutes: 60, reason: 'fallback:' + (error || mode) };
      source = 'fallback';
    }

    if (out.send) {
      fired.add(cand.key);
      bumpDay(day);
      lastResult = null;   // 结果等事后回填
    }

    if (log) {
      try {
        decisionLog.append(log.db, {
          at: new Date(now.getTime()).toISOString(),
          pointKey: cand.key,
          context: ctx,
          decision: out,
          source,
          latencyMs,
          error,
        });
      } catch (e) { lastError = 'log_write:' + String(e.message || e); }
    }

    return {
      fire: !!out.send,
      reason: out.send ? (source === 'agent' ? 'agent' : 'fallback') : 'agent_skip',
      message: out.message,
      reminder: cand.reminder,
      timeKey: cand.reminder.time,
      key: cand.key,
      minuteKey: minuteKey(now),
      nextInMinutes: out.nextInMinutes,
      source,
      error,
      elapsedMs: Date.now() - started,
      ctx,
    };
  }

  /** 事后回填结果：'hit' | 'miss' */
  function resolve(pointKey, outcome) {
    lastResult = outcome;
    if (log && log.writable) { try { return decisionLog.resolveOutcome(log.db, pointKey, outcome); } catch { /* 不影响主流程 */ } }
    return 0;
  }

  function close() { if (log) try { log.db.close(); } catch { /* ignore */ } }

  let lastBackfill = 0;
  let backfilling = false;

  /**
   * 结果回填：把「已发送、过了观察窗口、结果还空着」的记录补上 hit/miss。
   * 观察窗口 = 30 分钟（与实验口径一致）；判据 = 该窗口内在汇报工具上停留 >= 60 秒。
   * AW 拿不到就跳过（返回 null 不记为 miss），宁可没有结论也不许假结论。
   */
  async function backfill(nowMs = Date.now(), minAgeMin = 30) {
    if (!log || !log.writable || !aw || typeof aw.reportSecondsBetween !== 'function') return { checked: 0, written: 0 };
    const cutoff = new Date(nowMs - minAgeMin * 60000).toISOString();
    let rows = [];
    try { rows = decisionLog.pending(log.db, cutoff); } catch { return { checked: 0, written: 0 }; }
    let written = 0;
    for (const r of rows) {
      const t0 = Date.parse(r.at);
      if (!Number.isFinite(t0)) continue;
      const sec = await aw.reportSecondsBetween(t0, t0 + 30 * 60000);
      if (sec == null) continue;
      try { decisionLog.resolveOutcome(log.db, r.point_key, sec >= 60 ? 'hit' : 'miss'); written += 1; } catch { /* 单条失败不影响别的 */ }
    }
    return { checked: rows.length, written };
  }

  /** 提醒列表热更新（main 每 15 跳重建调度器时同步过来，不必重建引擎） */
  function setReminders(list) {
    reminders.length = 0;
    for (const r of list || []) reminders.push(r);
  }

  return {
    mode, tick, resolve, backfill, close, setReminders,
    stats: () => (log ? decisionLog.stats(log.db) : null),
    snapshot: () => ({ mode, firedCount: fired.size, lastError, writable: !!(log && log.writable) }),
  };
}

module.exports = { createEngine };

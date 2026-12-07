'use strict';

/* ===========================================================================
   本地观察层（替代 ActivityWatch 5600 HTTP 服务）
   ===========================================================================
   给 decision-engine.js 提供与 aw-source.js 完全兼容的接口：
     · snapshot(nowMs, windowMin) → 在线状态 / 前台类别 / 今日汇报分钟 / 距上次gap
     · reportSecondsBetween(t0Ms, t1Ms) → 区间内汇报工具停留秒数（结果回填）
   优先直读小督自己的 UsageTracker + UsageStore（0ms 响应、完全离线、无 5600 单点）；
   如显式传了 fallbackAw（如外部测试/指定 --aw-url）且本地采集未激活，再回退过去。
   =========================================================================== */

const { appCategory } = require('./decision-context');
const { todayLocal } = require('./usage-store');

function createLocalSource(opts = {}) {
  const getTracker = typeof opts.getTracker === 'function' ? opts.getTracker : () => null;
  const getStorage = typeof opts.getStorage === 'function' ? opts.getStorage : () => null;
  const fallbackAw = opts.fallbackAw || null;

  async function snapshot(nowMs = Date.now(), windowMin = 30) {
    const tracker = getTracker();
    const storage = getStorage();
    const dayStr = todayLocal(new Date(nowMs));

    let dbReportSec = 0;
    try {
      if (storage && typeof storage.getReportSecondsToday === 'function') {
        dbReportSec = storage.getReportSecondsToday(dayStr);
      }
    } catch { dbReportSec = 0; }

    if (tracker) {
      const obs = tracker.observationState(nowMs);
      const pendingSec = typeof tracker.pendingReportSeconds === 'function'
        ? tracker.pendingReportSeconds(dayStr)
        : 0;
      const st = tracker.status();
      if (st.tracking && obs.fresh) {
        return {
          ok: true,
          source: 'local',
          afk: obs.afk,
          foreground: obs.rawApp ? {
            app: obs.rawApp,
            title: obs.rawTitle,
            cat: appCategory(obs.rawApp, obs.rawTitle),
          } : null,
          reportTodayMin: Math.round((dbReportSec + pendingSec) / 60),
          lastReportGapMin: obs.lastReportAtMs != null
            ? Math.max(0, Math.round((nowMs - obs.lastReportAtMs) / 60000))
            : null,
        };
      }
    }

    if (fallbackAw && typeof fallbackAw.snapshot === 'function') {
      return fallbackAw.snapshot(nowMs, windowMin);
    }

    return {
      ok: false,
      error: 'local_tracker_inactive',
      afk: 'unknown',
      foreground: null,
      reportTodayMin: Math.round(dbReportSec / 60),
      lastReportGapMin: null,
    };
  }

  async function reportSecondsBetween(t0Ms, t1Ms) {
    const tracker = getTracker();
    if (tracker && typeof tracker.reportSecondsBetween === 'function') {
      const r = tracker.reportSecondsBetween(t0Ms, t1Ms);
      if (r && r.covered) return r.seconds;
    }
    if (fallbackAw && typeof fallbackAw.reportSecondsBetween === 'function') {
      return fallbackAw.reportSecondsBetween(t0Ms, t1Ms);
    }
    return null;
  }

  return {
    snapshot,
    reportSecondsBetween,
    describe: () => ({ mode: fallbackAw ? 'local+aw-fallback' : 'local-only' }),
  };
}

module.exports = { createLocalSource };

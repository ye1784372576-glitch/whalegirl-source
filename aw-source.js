'use strict';

/* ===========================================================================
   观察层：ActivityWatch 适配器（可选 · 只读 · 800ms 超时 · 失败不抛）
   ===========================================================================
   它回答三个问题，全部来自本机、离线：
     · 他现在在不在电脑前（afk）
     · 他正在干什么的大类（前台应用 → report/entertainment/browser/...）
     · 今天已经在汇报工具上待了多久、距上次多久
   只取「应用名 + 窗口标题」，不读任何内容；拿不到就返回 ok:false，
   上层退化成"只知道时间"的降级模式——这是赛题三"断网也能用"的一半。
   =========================================================================== */

const { appCategory } = require('./decision-context');

const DEFAULT_BASE = 'http://127.0.0.1:5600';
const DEFAULT_TIMEOUT = 800;
/* 容忍窗口：aw-server 返回的最后一个事件 duration 通常只到**上一次心跳**（可能比现在早几十秒），
   严格按"必须覆盖当前时刻"判断会频繁得到 unknown。2 分钟内的状态视为当前状态。 */
const STALE_MS = 120000;

const parseTs = (s) => Date.parse(String(s || '').replace(' ', 'T'));

function createAwSource(opts = {}) {
  const base = String(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '') + '/api/0';
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT;
  const transport = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  let cache = { at: 0, ids: null };

  async function getJson(url) {
    if (!transport) throw new Error('no_fetch');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await transport(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error('http_' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  async function bucketIds() {
    if (cache.ids && Date.now() - cache.at < 60000) return cache.ids;
    const all = await getJson(base + '/buckets/');
    const ids = Object.keys(all || {});
    const win = ids.find((i) => i.startsWith('aw-watcher-window')) || null;
    const afk = ids.find((i) => i.startsWith('aw-watcher-afk')) || null;
    cache = { at: Date.now(), ids: { win, afk } };
    return cache.ids;
  }

  async function events(id, fromMs, toMs) {
    if (!id) return [];
    const url = base + '/buckets/' + encodeURIComponent(id) + '/events?start=' + encodeURIComponent(new Date(fromMs).toISOString())
      + '&end=' + encodeURIComponent(new Date(toMs).toISOString()) + '&limit=-1';
    const body = await getJson(url);
    return Array.isArray(body) ? body : [];
  }

  /**
   * 取一份现场快照。
   * @param {number} nowMs
   * @param {number} windowMin 回看窗口（分钟）
   * @returns {Promise<{ok:boolean, error?:string, afk?:string, foreground?:object,
   *                    reportTodayMin?:number, lastReportGapMin?:number|null}>}
   */
  async function snapshot(nowMs = Date.now(), windowMin = 30) {
    try {
      const ids = await bucketIds();
      const dayStart = (() => {
        const d = new Date(nowMs + 8 * 3600 * 1000);
        return Date.parse(d.toISOString().slice(0, 10) + 'T00:00:00+08:00');
      })();
      const [afkEv, winEv] = await Promise.all([
        events(ids.afk, nowMs - windowMin * 60000, nowMs + 1000),
        events(ids.win, Math.min(dayStart, nowMs - windowMin * 60000), nowMs + 1000),
      ]);

      const nowAfk = afkEv
        .map((e) => ({ t: parseTs(e.timestamp), dur: Number(e.duration) || 0, status: (e.data || {}).status }))
        .filter((e) => Number.isFinite(e.t))
        .sort((a, b) => a.t - b.t)
        // ⚠️ 用 <=：AW 最后一个事件的 duration 恰好"吃到现在"，严格 < 会把**当前状态**判成 unknown
        //    （实测：not-afk 那条 3592.676s 正好结束在请求时刻）
        .filter((e) => e.t <= nowMs && nowMs <= e.t + e.dur * 1000 + STALE_MS)
        .pop();

      const wins = winEv
        .map((e) => ({ t: parseTs(e.timestamp), dur: Number(e.duration) || 0, app: (e.data || {}).app || '', title: (e.data || {}).title || '' }))
        .filter((e) => Number.isFinite(e.t))
        .sort((a, b) => a.t - b.t);

      const cur = wins.filter((e) => e.t <= nowMs && nowMs <= e.t + e.dur * 1000 + STALE_MS).pop() || null;
      const isReport = (e) => /deepseek/i.test(e.title) || /deepseek/i.test(e.app);
      let todaySec = 0;
      let lastEnd = null;
      for (const e of wins) {
        if (!isReport(e)) continue;
        if (e.t >= dayStart) todaySec += Math.min(e.t + e.dur * 1000, nowMs) > Math.max(e.t, dayStart) ? (Math.min(e.t + e.dur * 1000, nowMs) - Math.max(e.t, dayStart)) / 1000 : 0;
        lastEnd = e.t + e.dur * 1000;
      }
      return {
        ok: true,
        afk: nowAfk ? nowAfk.status : 'unknown',
        foreground: cur ? { app: cur.app, title: cur.title, cat: appCategory(cur.app, cur.title) } : null,
        reportTodayMin: Math.round(todaySec / 60),
        lastReportGapMin: lastEnd ? Math.round((nowMs - lastEnd) / 60000) : null,
        eventCount: wins.length,
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 80), afk: 'unknown', foreground: null, reportTodayMin: 0, lastReportGapMin: null };
    }
  }

  /**
   * 任意区间内的「汇报工具停留秒数」。结果回填用它：事后问一句"那 30 分钟他到底去没去汇报"。
   * 失败返回 null（调用方据此跳过，不误判成 miss）。
   */
  async function reportSecondsBetween(t0Ms, t1Ms) {
    try {
      const ids = await bucketIds();
      const evs = await events(ids.win, t0Ms, t1Ms);
      let sec = 0;
      for (const e of evs) {
        const t = parseTs(e.timestamp);
        if (!Number.isFinite(t)) continue;
        const data = e.data || {};
        if (!(/deepseek/i.test(data.title || '') || /deepseek/i.test(data.app || ''))) continue;
        const a = Math.max(t, t0Ms);
        const b = Math.min(t + (Number(e.duration) || 0) * 1000, t1Ms);
        if (b > a) sec += (b - a) / 1000;
      }
      return sec;
    } catch { return null; }
  }

  return { snapshot, reportSecondsBetween, describe: () => ({ base, timeoutMs, hasTransport: !!transport }) };
}

module.exports = { createAwSource, DEFAULT_BASE };

'use strict';

/* ===========================================================================
   回放数据集构建（离线实验用 · 只读两份副本库，绝不碰真库）
   ===========================================================================
   产出：每个「候选决策点」= 某天 × 某个提醒钟点，附当时的上下文 + 事后标签。
   为什么需要它：A/B 对比表要按「决策点」逐条打分，而不是按天拍脑袋。
   数据源：小督副本库（reminders/timer_sessions）+ ActivityWatch 副本库（窗口/AFK）
   用法：
     node scripts\\replay-dataset.js --db=<小督副本> --aw=<AW副本> --out=<json>
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TZ = 8 * 3600 * 1000;
const p2 = (n) => String(n).padStart(2, '0');
const localYmd = (ms) => { const d = new Date(ms + TZ); return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()); };

/** 'YYYY-MM-DD HH:MM:SS.ffffff+00:00' → epoch ms（AW 的 peewee 格式） */
const parseAwTs = (ts) => {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\.(\d{3})\d*\s*\+00:00$/.exec(String(ts || ''));
  return m ? Date.parse(m[1] + 'T' + m[2] + '.' + m[3] + 'Z') : NaN;
};

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

/* ---------- ActivityWatch 读取 ---------- */
function loadAw(p) {
  const db = new DatabaseSync(p, { readOnly: true });
  const rows = db.prepare('SELECT bucket_id, timestamp, duration, datastr FROM eventmodel ORDER BY timestamp').all();
  const win = [];
  const afk = [];
  for (const r of rows) {
    const t = parseAwTs(r.timestamp);
    if (!Number.isFinite(t)) continue;
    let d;
    try { d = JSON.parse(r.datastr); } catch { continue; }
    if (d.app != null || d.title != null) win.push({ t, dur: Number(r.duration) || 0, app: d.app || '', title: d.title || '' });
    else if (d.status) afk.push({ t, dur: Number(r.duration) || 0, status: d.status });
  }
  db.close();
  win.sort((a, b) => a.t - b.t);
  afk.sort((a, b) => a.t - b.t);
  return { win, afk };
}

const isReportApp = (e) => /deepseek/i.test(e.title) || /DeepSeek Harness/i.test(e.app);

function makeAwIndex(aw) {
  const ds = aw.win.filter(isReportApp);
  function overlapSec(events, t0, t1) {
    let s = 0;
    for (const e of events) {
      if (e.t + e.dur * 1000 <= t0) continue;
      if (e.t >= t1) break;
      const a = Math.max(e.t, t0);
      const b = Math.min(e.t + e.dur * 1000, t1);
      if (b > a) s += (b - a) / 1000;
    }
    return s;
  }
  function covering(list, t) {
    let lo = 0; let hi = list.length - 1; let ans = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = list[mid];
      if (e.t <= t) { if (t < e.t + e.dur * 1000) ans = e; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }
  return {
    overlapSec,
    dsSec: (t0, mins) => overlapSec(ds, t0, t0 + mins * 60000),
    afkAt: (t) => { const e = covering(aw.afk, t); return e ? e.status : 'unknown'; },
    fgAt: (t) => covering(aw.win, t),
    dsSecondsBetween: (a, b) => overlapSec(ds, a, b),
  };
}

const { appCategory } = require('../decision-context');

function main() {
  const dbPath = argOf('db');
  const awPath = argOf('aw');
  const outPath = argOf('out');
  if (!dbPath || !awPath || !outPath) {
    console.error('用法: node scripts\\replay-dataset.js --db=<小督副本> --aw=<AW副本> --out=<json>');
    process.exit(2);
  }

  const wg = new DatabaseSync(dbPath, { readOnly: true });
  const slots = wg.prepare('SELECT time FROM reminders WHERE enabled=1 ORDER BY time').all();
  const sessions = wg.prepare("SELECT started_at, completed, actual_duration_ms FROM timer_sessions WHERE phase='focus' ORDER BY started_at").all()
    .map((s) => ({ t: Date.parse(s.started_at), completed: s.completed, act: s.actual_duration_ms || 0 }));
  wg.close();

  const aw = loadAw(awPath);
  const idx = makeAwIndex(aw);

  const firstDay = argOf('from', '2026-09-18');
  const lastDay = argOf('to', '2026-11-02');
  const days = [];
  for (let t = Date.parse(firstDay + 'T00:00:00+08:00'); localYmd(t) <= lastDay; t += 86400000) days.push(localYmd(t));

  const points = [];
  for (const day of days) {
    const dayStart = Date.parse(day + 'T00:00:00+08:00');
    const yStart = dayStart - 86400000;
    const dsYdayMin = Math.round(idx.dsSecondsBetween(yStart, dayStart) / 60);
    for (const s of slots) {
      const [h, mi] = s.time.split(':').map(Number);
      const t = dayStart + (h * 60 + mi) * 60000;
      const fg = idx.fgAt(t);
      let lastGap = null;
      for (let i = aw.win.length - 1; i >= 0; i -= 1) {
        const e = aw.win[i];
        if (e.t >= t) continue;
        if (isReportApp(e)) { lastGap = Math.round((t - (e.t + e.dur * 1000)) / 60000); break; }
      }
      const dsAfter = idx.dsSec(t, 30);
      const focusHit = sessions.find((x) => x.t >= t && x.t <= t + 30 * 60000) || null;
      points.push({
        id: day + ' ' + s.time,
        at: t,
        day,
        slot: s.time,
        weekday: new Date(t).getUTCDay(),
        afk: idx.afkAt(t),
        fgApp: fg ? fg.app : '',
        fgTitle: fg ? String(fg.title).slice(0, 60) : '',
        fgCat: appCategory(fg && fg.app, fg && fg.title),
        dsTodayMin: Math.round(idx.dsSecondsBetween(dayStart, t) / 60),
        dsYdayMin,
        lastGapMin: lastGap,
        ds30Sec: Math.round(dsAfter),
        labelDs30: dsAfter >= 60,
        labelFocus30: !!focusHit,
      });
    }
  }

  // A 组稳健性：候选槽位 vs 真实送达
  const popTitles = new Set(['学习进度汇报提醒', '小督 · 学习进度汇报提醒', '小督 · 提醒']);
  const clusters = [];
  for (const e of aw.win) {
    if (!popTitles.has(e.title)) continue;
    const last = clusters[clusters.length - 1];
    if (last && e.title === last.title && e.t - last.end <= 120000) last.end = Math.max(last.end, e.t + e.dur * 1000);
    else clusters.push({ t: e.t, end: e.t + e.dur * 1000, title: e.title });
  }
  let matched = 0;
  for (const c of clusters) if (points.some((p) => Math.abs(p.at - c.t) <= 10 * 60000)) matched += 1;

  const present = points.filter((p) => p.afk === 'not-afk');
  const hitAll = points.filter((p) => p.labelDs30).length;
  const hitPresent = present.filter((p) => p.labelDs30).length;
  const summary = {
    generatedAt: new Date().toISOString(),
    window: { from: days[0], to: days[days.length - 1], days: days.length },
    slotsPerDay: slots.length,
    points: points.length,
    deliveredActual: clusters.length,
    deliveredMatchedToSlot: matched,
    aGroup: {
      sent: points.length,
      presentSent: present.length,
      hit: hitAll,
      convRate: +(100 * hitAll / points.length).toFixed(1),
      presentHit: hitPresent,
      presentConvRate: +(100 * hitPresent / Math.max(1, present.length)).toFixed(1),
      afkSent: points.length - present.length,
      focus30: points.filter((p) => p.labelFocus30).length,
    },
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ summary, points }, null, 1), 'utf8');
  console.log(JSON.stringify(summary, null, 1));
  console.log('\n-> ' + outPath);
}

main();

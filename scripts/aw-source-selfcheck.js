'use strict';

/* ===========================================================================
   aw-source 自检（注入假 transport，不依赖真实 ActivityWatch）
   ===========================================================================
   验三件：当前状态能取到（含"事件恰好结束在现在"这个边界）、区间秒数算得对、
   服务挂了要降级而不是抛异常。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { createAwSource } = require('../aw-source');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  console.log('CHECK ' + (cond ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  (' + detail + ')' : ''));
}

const NOW = Date.parse('2026-11-15T09:18:22.133Z');
const iso = (ms) => new Date(ms).toISOString();
const buckets = { 'aw-watcher-window_x': {}, 'aw-watcher-afk_x': {} };

function fakeFetch(url) {
  const u = String(url);
  if (u.endsWith('/buckets/')) return Promise.resolve({ ok: true, json: async () => buckets });
  if (u.includes('aw-watcher-afk')) {
    return Promise.resolve({ ok: true, json: async () => [{ timestamp: iso(NOW - 3592.676 * 1000), duration: 3592.676, data: { status: 'not-afk' } }] });
  }
  if (u.includes('aw-watcher-window')) {
    return Promise.resolve({
      ok: true,
      json: async () => [
        { timestamp: iso(NOW - 400e3), duration: 300, data: { app: 'DeepSeek Harness.exe', title: '华为ICT大赛 — DeepSeek Harness' } },
        // 最后一条结束在 60 秒前：aw-server 常这样（duration 只到上次心跳），靠容忍窗口仍要能判出当前应用
        { timestamp: iso(NOW - 180e3), duration: 120, data: { app: 'msedge.exe', title: 'BiliBili' } },
      ],
    });
  }
  return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
}

(async () => {
  const aw = createAwSource({ fetch: fakeFetch });
  const s = await aw.snapshot(NOW, 30);
  check('快照可取', s.ok === true, s.error);
  check('AFK 状态不是 unknown（事件恰好结束在现在的边界）', s.afk === 'not-afk', s.afk);
  check('取到最近的窗口事件（容忍窗口内）并归类', !!(s.foreground && s.foreground.cat === 'browser'), s.foreground && s.foreground.cat);
  check('今日汇报分钟按区间累加', s.reportTodayMin >= 4 && s.reportTodayMin <= 6, 'reportTodayMin=' + s.reportTodayMin);

  const sec = await aw.reportSecondsBetween(NOW - 600e3, NOW);
  check('区间秒数只算汇报类应用', Math.round(sec) === 300, 'sec=' + sec);

  const dead = createAwSource({ fetch: () => Promise.reject(new Error('econnrefused')) });
  const d = await dead.snapshot(NOW, 30);
  check('服务挂了降级不抛异常', d.ok === false && d.afk === 'unknown', d.error);
  const dsec = await dead.reportSecondsBetween(NOW - 600e3, NOW);
  check('区间读取失败返回 null（不误判成 miss）', dsec === null, String(dsec));

  const failed = results.filter((r) => !r.ok);
  fs.mkdirSync(path.join(__dirname, '..', '_evidence'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', '_evidence', 'aw-source-selfcheck.log'),
    ['# aw-source 自检 ' + new Date().toISOString(), ...results.map((r) => 'CHECK ' + (r.ok ? 'ok  ' : 'fail') + ' ' + r.name + (r.detail ? '  (' + r.detail + ')' : '')), 'SUMMARY pass=' + (results.length - failed.length) + '/' + results.length].join('\n') + '\n', 'utf8');
  console.log('SUMMARY pass=' + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
})();

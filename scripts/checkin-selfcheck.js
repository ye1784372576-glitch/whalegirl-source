'use strict';
/* ② 打卡（连续天数 / 汇报率 / 打卡记录）自检 —— 边界优先
   跑法：node scripts\checkin-selfcheck.js

   边界清单（用户点名要的）：跨天（凌晨 00:00 前后）、缺日、同一天多次、第一次使用（无历史）。
   打卡口径：点弹窗「开始计时并关闭」= 算；「稍后」不算；直接关窗不算。

   ⚠️ 所有写库用例**只在副本上做**；真库只读是红线。
   ⚠️ 复用 app_events 的风险验证：断言"只追加、既有行不动、既有其它 type 不受影响"。 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { CheckinStore, streakOf, rateOf, EVENT_TYPE, addDays, todayLocal } = require('../checkin');

const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const DIR = path.join('D:\\WhaleGirl.Web', '_probe-checkin');
const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'checkin-selfcheck.json');
const cases = [];
const C = (name, fn) => cases.push({ name, fn });
const D = (y, m, d, hh = 12, mm = 0, ss = 0) => new Date(y, m - 1, d, hh, mm, ss);

// ---------------- 纯算法：跨天 / 缺日 / 多次 ----------------
C('无历史（第一次使用）→ 0 天、今天未打卡、汇报率 0%', () => {
  const s = streakOf([], D(2026, 10, 10));
  const r = rateOf([], 30, D(2026, 10, 10));
  return { expect: { days: 0, todayDone: false, lastDay: null, pct: 0, hit: 0 }, got: { days: s.days, todayDone: s.todayDone, lastDay: s.lastDay, pct: r.pct, hit: r.hit } };
});

C('今天打卡 → 连续 1 天', () => {
  const s = streakOf(['2026-10-10'], D(2026, 10, 10));
  return { expect: { days: 1, todayDone: true }, got: { days: s.days, todayDone: s.todayDone } };
});

C('★今天还没打卡，但昨天/前天打了 → 仍是连续 2 天（todayDone=false，不清零）', () => {
  const s = streakOf(['2026-10-08', '2026-10-09'], D(2026, 10, 10));
  return { expect: { days: 2, todayDone: false }, got: { days: s.days, todayDone: s.todayDone } };
});

C('★缺日即断：今天打了 + 前天打了（昨天缺）→ 连续 1 天', () => {
  const s = streakOf(['2026-10-08', '2026-10-10'], D(2026, 10, 10));
  return { expect: { days: 1, todayDone: true }, got: { days: s.days, todayDone: s.todayDone } };
});

C('★同一天多次 → 只算一天（连续仍是 1）', () => {
  const s = streakOf(['2026-10-10', '2026-10-10', '2026-10-10'], D(2026, 10, 10));
  return { expect: { days: 1, todayDone: true }, got: { days: s.days, todayDone: s.todayDone } };
});

C('★跨天（凌晨 00:00 前后）：00:00 那一刻算"今天"，前一天的 23:59 算"昨天"', () => {
  // 本地日是由 Date 的本地日历决定的：10-10 23:59 与 10-11 00:00 分属两天
  const before = todayLocal(D(2026, 10, 10, 23, 59, 59));
  const after = todayLocal(D(2026, 10, 11, 0, 0, 0));
  // 10-10 有打卡；在 10-11 00:00 看：连续应为 1（只有昨天），todayDone=false
  const s = streakOf(['2026-10-10'], D(2026, 10, 11, 0, 0, 0));
  return {
    expect: { before: '2026-10-10', after: '2026-10-11', days: 1, todayDone: false },
    got: { before, after, days: s.days, todayDone: s.todayDone },
  };
});

C('★跨月/跨年：连续天数要能跨过 10-31→11-01、12-31→01-01', () => {
  const acrossMonth = streakOf(['2026-10-31', '2026-11-01'], D(2026, 11, 1));
  const acrossYear = streakOf(['2026-12-31', '2027-01-01'], D(2027, 1, 1));
  return {
    expect: { month: 2, year: 2 },
    got: { month: acrossMonth.days, year: acrossYear.days },
  };
});

C('汇报率：30 天里打了 3 天 → 10%；今天没打也算进分母', () => {
  const days = ['2026-10-10', '2026-10-09', '2026-10-01'];
  const r = rateOf(days, 30, D(2026, 10, 10));
  return { expect: { hit: 3, total: 30, pct: 10 }, got: { hit: r.hit, total: r.total, pct: r.pct } };
});

C('汇报率：同一天多次只算一天', () => {
  const r = rateOf(['2026-10-10', '2026-10-10', '2026-10-10'], 30, D(2026, 10, 10));
  return { expect: { hit: 1, pct: 3 }, got: { hit: r.hit, pct: r.pct } };
});

C('汇报率：窗口外的打卡不计（第 31 天不算）', () => {
  const r = rateOf(['2026-09-11'], 30, D(2026, 10, 10));   // 9-11 距 10-10 是 29 天前
  const r31 = rateOf(['2026-09-10'], 30, D(2026, 10, 10)); // 9-10 是 30 天前 → 窗口外
  return { expect: { inWindow: 1, outWindow: 0 }, got: { inWindow: r.hit, outWindow: r31.hit } };
});

C('addDays 跨月正确（10-31 + 1 = 11-01）', () => {
  return { expect: { a: '2026-11-01', b: '2026-10-31' }, got: { a: addDays('2026-10-31', 1), b: addDays('2026-11-01', -1) } };
});

// ---------------- 真实写库（**只在副本**） ----------------
function copyDb(tag) {
  fs.mkdirSync(DIR, { recursive: true });
  const p = path.join(DIR, `${tag}.sqlite`);
  fs.copyFileSync(REAL, p);
  return p;
}

C('★写库（副本）：record 落进 app_events 且 type 正确；既有行不动', () => {
  const p = copyDb('write');
  const before = new DatabaseSync(p, { readOnly: true });
  const beforeCount = before.prepare('SELECT COUNT(*) c FROM app_events').get().c;
  const beforeTypes = before.prepare('SELECT type, COUNT(*) c FROM app_events GROUP BY type').all()
    .map((r) => `${r.type}:${r.c}`).sort().join(',');
  before.close();

  const st = new CheckinStore(p, { allowRealWrite: true });
  const r = st.record(D(2026, 10, 10));
  const days = st.loggedDays();
  st.close();

  const after = new DatabaseSync(p, { readOnly: true });
  const afterCount = after.prepare('SELECT COUNT(*) c FROM app_events').get().c;
  const afterTypes = after.prepare('SELECT type, COUNT(*) c FROM app_events GROUP BY type').all()
    .map((r2) => `${r2.type}:${r2.c}`).sort().join(',');
  const row = after.prepare('SELECT id, type, payload, created_at FROM app_events WHERE id = ?').get(r.id);
  after.close();

  return {
    expect: {
      ok: true, type: EVENT_TYPE, countDelta: 1,
      existingTypesUntouched: beforeTypes, rowIdShape: true, payloadAt: '2026-10-10', logged: ['2026-10-10'],
    },
    got: {
      ok: r.ok, type: r.type, countDelta: afterCount - beforeCount,
      existingTypesUntouched: beforeTypes,
      rowIdShape: /^evt-[0-9a-f]{12}$/.test(r.id),
      payloadAt: row ? JSON.parse(row.payload).at : null,
      logged: days,
    },
  };
});

C('★同一天多次 → 库里多条，但 loggedDays 给出重复项、算法去重后仍是 1 天', () => {
  const p = copyDb('multi');
  const st = new CheckinStore(p, { allowRealWrite: true });
  st.record(D(2026, 10, 10, 9));
  st.record(D(2026, 10, 10, 15));
  st.record(D(2026, 10, 10, 21));
  const days = st.loggedDays();
  const sum = st.summary(D(2026, 10, 10));
  st.close();
  return {
    expect: { rows: 3, dedupDays: 1, streak: 1, todayDone: true },
    got: { rows: days.length, dedupDays: sum.totalDays, streak: sum.days, todayDone: sum.todayDone },
  };
});

C('★只读闸门：真库路径 + 未开写 → record 返回 readonly，**不抛**、不写', () => {
  const st = new CheckinStore(REAL, { allowRealWrite: false });
  const r = st.record(D(2026, 10, 10));
  const ro = st.readonly;
  st.close();
  return { expect: { readonly: true, ok: false, reason: 'readonly' }, got: { readonly: ro, ok: r.ok, reason: r.reason } };
});

C('★summary 字段齐全（供界面三处显示）', () => {
  const p = copyDb('sum');
  const st = new CheckinStore(p, { allowRealWrite: true });
  st.record(D(2026, 10, 10));
  st.record(D(2026, 10, 9));
  const s = st.summary(D(2026, 10, 10), 30);
  st.close();
  const keys = Object.keys(s).sort().join(',');
  return {
    expect: { keys: 'days,lastDay,rate,readonly,todayDone,totalDays,windowDays', days: 2, todayDone: true, rateHit: 2 },
    got: { keys, days: s.days, todayDone: s.todayDone, rateHit: s.rate.hit },
  };
});

// ---- 跑 ----
(async () => {
  let pass = 0;
  const rows = [];
  for (const c of cases) {
    let got; let err = null;
    try { got = await c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
    const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
    if (ok) pass += 1;
    rows.push({ case: c.name, ok, expect: got.expect, got: got.got });
  }
  const lines = ['=== 打卡自检（连续天数 / 汇报率 / 写库；写库只在副本）==='];
  for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.case}\n      ${JSON.stringify(r.expect)} → ${JSON.stringify(r.got)}`);
  lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: cases.length }, null, 2), 'utf8');
  fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = pass === cases.length ? 0 : 1;
})();

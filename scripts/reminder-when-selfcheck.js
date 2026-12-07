'use strict';
/* 时间轴「已过 / 未到」边界自检（reminder-when.js）
   跑法：node scripts\reminder-when-selfcheck.js
   为什么单独测：这是**有边界条件**的判定（比较分钟数、跨午夜阈值是 0），
   画错一边用户就会看到"还没到的被划掉"。 */

const fs = require('node:fs');
const path = require('node:path');
const { whenOf, toMinutes, fallbackThreshold } = require('../reminder-when');

const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'reminder-when-selfcheck.json');
const CASES = [];
const T = (name, fn) => CASES.push({ name, fn });

const M = (h, m) => h * 60 + m;

// ---------- 基本三态 ----------
T('阈值 12:00：11:59 已过 / 12:00 下一条 / 12:01 未到', () => {
  return {
    expect: { a: 'past', b: 'next', c: 'future' },
    got: { a: whenOf('11:59', M(12, 0)), b: whenOf('12:00', M(12, 0)), c: whenOf('12:01', M(12, 0)) },
  };
});

// ---------- 跨午夜边界（重点） ----------
T('★跨午夜：阈值 null（今天全过完）→ 23:59 与 00:00 都算**已过**，不是"未到"', () => {
  return {
    expect: { late: 'past', midnight: 'past' },
    got: { late: whenOf('23:59', null), midnight: whenOf('00:00', null) },
  };
});

T('★阈值 1380（=23:00 是今天最后一条）→ 23:00 下一条、23:59 未到、22:59 已过', () => {
  return {
    expect: { a: 'past', b: 'next', c: 'future' },
    got: { a: whenOf('22:59', M(23, 0)), b: whenOf('23:00', M(23, 0)), c: whenOf('23:59', M(23, 0)) },
  };
});

T('★"刚过 1 分钟"：阈值 20:01（20:00 那条刚触发完，下一条是 20:01）→ 20:00 已过', () => {
  return {
    expect: { zero: 'past', onePast: 'next' },
    got: { zero: whenOf('20:00', M(20, 1)), onePast: whenOf('20:01', M(20, 1)) },
  };
});

T('★哨兵值绝不落进合法值域：0 是合法分钟数（00:00），必须按数值比，不能当"没有了"', () => {
  // 这就是我第一版的设计错误：用 0 当"今天全过完"，于是 00:00 被判成 next、
  // 23:59 被判成 future —— 整个列表画反。现在 0 只当普通阈值。
  return {
    expect: { midnightIsNext: 'next', lateIsFuture: 'future', sentinelIsNull: true },
    got: {
      midnightIsNext: whenOf('00:00', 0),
      lateIsFuture: whenOf('23:59', 0),
      sentinelIsNull: require('../reminder-when').NO_MORE_TODAY === null,
    },
  };
});

// ---------- 缺失 / 非法输入：绝不猜 ----------
T('阈值缺失（undefined/NaN）→ unknown（不猜成 past）', () => {
  return {
    expect: { a: 'unknown', b: 'unknown' },
    got: { a: whenOf('12:00', undefined), b: whenOf('12:00', NaN) },
  };
});

T('时间非法 → unknown', () => {
  return {
    expect: { a: 'unknown', b: 'unknown', c: 'unknown', d: 'unknown' },
    got: { a: whenOf('25:99', 600), b: whenOf('12', 600), c: whenOf('', 600), d: whenOf(null, 600) },
  };
});

T('toMinutes：合法/非法边界', () => {
  return {
    expect: { a: 0, b: M(23, 59), c: null, d: null, e: M(7, 5) },
    got: { a: toMinutes('00:00'), b: toMinutes('23:59'), c: toMinutes('24:00'), d: toMinutes('12:60'), e: toMinutes('7:05') },
  };
});

T('fallbackThreshold：最晚那条 + 1（让最后一条成为"下一条"）', () => {
  return {
    expect: { a: M(23, 51), b: 1, c: null },
    got: {
      a: fallbackThreshold(['07:05', '12:00', '23:50']),
      b: fallbackThreshold(['00:00']),
      c: fallbackThreshold([]),
    },
  };
});

// ---------- 用真库的十条时间跑一遍，确认"恰有一条 next" ----------
T('★真库十条时间（阈值=12:00）→ 恰有一条 next，其余分居 past/future', () => {
  const REAL = ['00:32', '12:00', '18:00', '19:00', '20:00', '21:00', '22:00', '22:30', '23:00', '23:30', '23:50'];
  const got = REAL.map((t) => whenOf(t, M(12, 0)));
  return {
    expect: { nextCount: 1, pastCount: 1, futureCount: 9 },
    got: {
      nextCount: got.filter((x) => x === 'next').length,
      pastCount: got.filter((x) => x === 'past').length,
      futureCount: got.filter((x) => x === 'future').length,
    },
  };
});

T('★真库十条时间（阈值=null，今天全过完）→ **全部 past**，没有 next', () => {
  const REAL = ['00:32', '12:00', '18:00', '19:00', '20:00', '21:00', '22:00', '22:30', '23:00', '23:30', '23:50'];
  const got = REAL.map((t) => whenOf(t, null));
  return {
    expect: { allPast: true, nextCount: 0 },
    got: { allPast: got.every((x) => x === 'past'), nextCount: got.filter((x) => x === 'next').length },
  };
});

// ---- 跑 ----
let pass = 0;
const rows = [];
for (const c of CASES) {
  let got; let err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ case: c.name, ok, expect: got.expect, got: got.got });
}
const lines = ['=== 时间轴「已过 / 未到」边界自检 ==='];
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.case}\n      ${JSON.stringify(r.expect)} → ${JSON.stringify(r.got)}`);
lines.push('', `合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: CASES.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === CASES.length ? 0 : 1;

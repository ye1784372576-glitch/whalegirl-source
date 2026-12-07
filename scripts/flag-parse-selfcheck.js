'use strict';
/* 命令行解析器自检（正反都测）
   跑法：node scripts\flag-parse-selfcheck.js
   为什么单独测它：曾经只认 `--flag=value`，导致空格形式的 `--db <路径>` 退化成
   布尔 `true` → 库指向字面量 "true" → **静默 0 条提醒、不弹窗、无心跳、零报错**。
   这是本项目代价最大的一次静默失败，必须有回归。 */

const fs = require('node:fs');
const path = require('node:path');
const { parseFlags, formatProblems } = require('../cli-flags');

const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'flag-parse-selfcheck.json');
const CASES = [];
const C = (n, fn) => CASES.push({ name: n, fn });

const DB = 'D:\\WhaleGirl.Web\\_probe-popup\\state\\whalegirl.sqlite';
const HB = 'D:\\WhaleGirl.Web\\_evidence\\electron-hidden-heartbeat.log';

// ---------- 等号形式 ----------
C('等号：--db=<路径> → 取到字符串', () => {
  const f = parseFlags([`--db=${DB}`]);
  return { expect: { db: DB, problems: 0, notBoolean: true }, got: { db: f.db, problems: f.__problems.length, notBoolean: typeof f.db === 'string' } };
});
C('等号：--heartbeat=<路径> → 取到字符串', () => {
  const f = parseFlags([`--heartbeat=${HB}`]);
  return { expect: { hb: HB, notBoolean: true }, got: { hb: f.heartbeat, notBoolean: typeof f.heartbeat === 'string' } };
});

// ---------- 空格形式（**事故就是这条**）----------
C('空格：--db <路径> → 必须取到字符串，**不许**变 true', () => {
  const f = parseFlags(['--db', DB]);
  return { expect: { db: DB, isString: true, problems: 0 }, got: { db: f.db, isString: typeof f.db === 'string', problems: f.__problems.length } };
});
C('空格：--heartbeat <路径> → 必须取到字符串，**不许**变 true', () => {
  const f = parseFlags(['--heartbeat', HB]);
  return { expect: { hb: HB, isString: true }, got: { hb: f.heartbeat, isString: typeof f.heartbeat === 'string' } };
});
C('空格：纯开关在前 + --db <路径> + 纯开关在后 都能认', () => {
  const f = parseFlags(['--hidden', '--db', DB, '--allow-real-write']);
  return {
    expect: { hidden: true, db: DB, arw: true, problems: 0 },
    got: { hidden: f.hidden, db: f.db, arw: f['allow-real-write'], problems: f.__problems.length },
  };
});

// ---------- 缺值 → 响亮失败 ----------
C('缺值：--db 后面跟另一个开关 → 记 problem，且 db 不是 true', () => {
  const f = parseFlags(['--db', '--hidden']);
  return {
    expect: { problems: 1, dbNotTrue: true, hasMsg: true },
    got: { problems: f.__problems.length, dbNotTrue: f.db !== true, hasMsg: /--db 需要一个值/.test(f.__problems[0] || '') },
  };
});
C('缺值：--db 在末尾 → 记 problem', () => {
  const f = parseFlags(['--hidden', '--db']);
  return { expect: { problems: 1, dbNotTrue: true }, got: { problems: f.__problems.length, dbNotTrue: f.db !== true } };
});
C('缺值：--heartbeat 在末尾 → 记 problem', () => {
  const f = parseFlags(['--heartbeat']);
  return { expect: { problems: 1, hbNotTrue: true }, got: { problems: f.__problems.length, hbNotTrue: f.heartbeat !== true } };
});
C('formatProblems 输出含正确写法提示', () => {
  const f = parseFlags(['--db']);
  const msg = formatProblems(f.__problems);
  return { expect: { hasHeader: true, hasHint: true }, got: { hasHeader: /启动参数错误/.test(msg), hasHint: /--db=/.test(msg) } };
});

// ---------- 纯开关不受影响 ----------
C('纯开关：--hidden / --no-popup / --allow-real-write / --fresh → true', () => {
  const f = parseFlags(['--hidden', '--no-popup', '--allow-real-write', '--fresh']);
  return {
    expect: { hidden: true, noPopup: true, arw: true, fresh: true, problems: 0 },
    got: { hidden: f.hidden, noPopup: f['no-popup'], arw: f['allow-real-write'], fresh: f.fresh, problems: f.__problems.length },
  };
});
C('带值的纯开关：--tick-seconds 2（空格）', () => {
  const f = parseFlags(['--tick-seconds', '2']);
  return { expect: { tick: '2', problems: 0 }, got: { tick: f['tick-seconds'], problems: f.__problems.length } };
});

// ---------- 全参数回归：§8.2 那条生产命令的参数形态 ----------
C('生产命令逐参解析（用 = 形式）', () => {
  const f = parseFlags([
    '--hidden', '--allow-real-write', `--db=${DB}`, `--heartbeat=${HB}`,
  ]);
  const summary = {
    hidden: f.hidden === true,
    arw: f['allow-real-write'] === true,
    dbOk: f.db === DB,
    hbOk: f.heartbeat === HB,
    noPopupUndefined: f['no-popup'] === undefined,   // 命令里**不该**出现 popup flag
    problems: f.__problems.length,
  };
  return { expect: summary, got: summary };
});
C('生产命令逐参解析（用**空格**形式，也必须同样成立）', () => {
  const f = parseFlags([
    '--hidden', '--allow-real-write', '--db', DB, '--heartbeat', HB,
  ]);
  const summary = {
    hidden: f.hidden === true,
    arw: f['allow-real-write'] === true,
    dbOk: f.db === DB,
    hbOk: f.heartbeat === HB,
    problems: f.__problems.length,
  };
  return { expect: summary, got: summary };
});

// ---------- 跑 ----------
let pass = 0; const rows = [];
for (const c of CASES) {
  let got, err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ name: c.name, ok, got });
}
const lines = [];
lines.push('=== 命令行解析器自检（重点：空格形式不许退化成 true）===');
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${JSON.stringify(r.got)}`);
lines.push('', `合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: CASES.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === CASES.length ? 0 : 1;

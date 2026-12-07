'use strict';
/* 心跳轮转自检（把阈值调小跑一遍，断言真的轮转 / 没丢当前行 / 旧文件在 / 超 7 天被删）
   跑法：node scripts\heartbeat-log-selfcheck.js */

const fs = require('node:fs');
const path = require('node:path');
const H = require('../heartbeat-log');

const DIR = path.join('D:\\WhaleGirl.Web', '_probe-logrot');
const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'heartbeat-log-selfcheck.json');
const cases = [];
const C = (name, fn) => cases.push({ name, fn });

function fresh() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  return path.join(DIR, 'hb.log');
}

const NOW = new Date(2026, 9, 10, 18, 30, 0);

C('不超阈值 → 不轮转', () => {
  const f = fresh();
  fs.writeFileSync(f, 'a\r\nb\r\nc\r\n', 'utf8');
  const r = H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1024, now: NOW });
  return { expect: { rotated: false, stillThere: true }, got: { rotated: r.rotated, stillThere: fs.existsSync(f) } };
});

C('超**行数**阈值 → 轮转，旧文件在、新文件头有标记', () => {
  const f = fresh();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\r\n') + '\r\n';
  fs.writeFileSync(f, lines, 'utf8');
  const r = H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1e9, now: NOW });
  const head = fs.readFileSync(f, 'utf8').split('\r\n')[0];
  return {
    expect: { rotated: true, oldExists: true, newHasMarker: true, oldNameOk: true },
    got: {
      rotated: r.rotated,
      oldExists: fs.existsSync(r.to),
      newHasMarker: /上一份心跳已轮转/.test(head),
      oldNameOk: /hb-\d{8}-\d{6}\.log$/.test(path.basename(r.to)),
    },
  };
});

C('超**字节**阈值 → 同样轮转', () => {
  const f = fresh();
  fs.writeFileSync(f, 'x'.repeat(5000), 'utf8');
  const r = H.rotateIfNeeded(f, { maxLines: 1e9, maxBytes: 1000, now: NOW });
  return { expect: { rotated: true }, got: { rotated: r.rotated } };
});

C('**没丢当前行**：轮转后新写的内容完整可读', () => {
  const f = fresh();
  fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `old ${i}`).join('\r\n') + '\r\n', 'utf8');
  H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1e9, now: NOW });
  // 轮转后按生产那样继续追加
  fs.appendFileSync(f, '18:30:01 [hidden] tick #1 fire=none\r\n', 'utf8');
  const body = fs.readFileSync(f, 'utf8');
  return {
    expect: { hasTick: true, hasMarker: true, tailOk: true },
    got: {
      hasTick: /tick #1 fire=none/.test(body),
      hasMarker: /上一份心跳已轮转/.test(body),
      tailOk: body.trimEnd().endsWith('tick #1 fire=none'),
    },
  };
});

C('旧文件内容完整（20 行都在）', () => {
  const f = fresh();
  fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `old ${i}`).join('\r\n') + '\r\n', 'utf8');
  const r = H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1e9, now: NOW });
  const old = fs.readFileSync(r.to, 'utf8');
  return { expect: { lines: 20, first: 'old 0', last: 'old 19' }, got: { lines: H.countLines(r.to), first: old.split('\r\n')[0], last: old.trim().split('\r\n').pop() } };
});

C('**超 7 天的旧轮转文件被删**，7 天内的保留', () => {
  const f = fresh();
  fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `x${i}`).join('\r\n') + '\r\n', 'utf8');
  // 造两个旧轮转文件：一个 8 天前、一个 2 天前
  const oldDir = path.dirname(f);
  const mk = (name, ageDays) => {
    const p = path.join(oldDir, name);
    fs.writeFileSync(p, 'old\r\n', 'utf8');
    const t = NOW.getTime() - ageDays * 86400000;
    fs.utimesSync(p, new Date(t), new Date(t));
    return p;
  };
  const p8 = mk('hb-20261002-120000.log', 8);
  const p2 = mk('hb-20261008-120000.log', 2);
  const r = H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1e9, keepDays: 7, now: NOW });
  return {
    expect: { deleted8: true, kept2: true, deletedList: ['hb-20261002-120000.log'] },
    got: { deleted8: !fs.existsSync(p8), kept2: fs.existsSync(p2), deletedList: r.deleted },
  };
});

C('不相关文件（名字不匹配）**不会被删**', () => {
  const f = fresh();
  fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `x${i}`).join('\r\n') + '\r\n', 'utf8');
  const keep = path.join(path.dirname(f), 'notes.txt');
  fs.writeFileSync(keep, 'manual', 'utf8');
  const t = NOW.getTime() - 30 * 86400000;
  fs.utimesSync(keep, new Date(t), new Date(t));
  H.rotateIfNeeded(f, { maxLines: 10, maxBytes: 1e9, keepDays: 7, now: NOW });
  return { expect: { stillThere: true }, got: { stillThere: fs.existsSync(keep) } };
});

C('节流器：短时间内只检查一次', () => {
  const f = fresh();
  fs.writeFileSync(f, 'a\r\n', 'utf8');
  const m = H.makeThrottledRotator(f, { maxLines: 10, maxBytes: 1e9, everyMs: 3600000 });
  const a = m(NOW);                                  // 第一次检查
  const b = m(new Date(NOW.getTime() + 60 * 1000));  // 1 分钟后 → 应被节流
  const c = m(new Date(NOW.getTime() + 2 * 3600000));// 2 小时后 → 再检查
  return { expect: { first: false, throttled: null, later: false }, got: { first: a && a.rotated, throttled: b, later: c && c.rotated } };
});

C('生产默认阈值就是 10000 行 / 1MB / 7 天', () => {
  return { expect: { lines: 10000, bytes: 1048576, days: 7 }, got: { lines: H.MAX_LINES, bytes: H.MAX_BYTES, days: H.KEEP_DAYS } };
});

// ---- 跑 ----
const w = (s, n) => String(s).padEnd(n);
let pass = 0; const rows = [];
for (const c of cases) {
  let got, err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ name: c.name, ok, got });
}
const lines = ['=== 心跳日志轮转自检 ==='];
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${JSON.stringify(r.got)}`);
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

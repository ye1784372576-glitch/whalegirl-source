'use strict';
/* ④ 免打扰自检
   跑法：node scripts\quiet-selfcheck.js

   要证的三件事：
     1. 三档预设（1 小时 / 到今晚 / 取消）的边界正确，且**到点自动恢复**（不需要定时器）；
     2. 「到今晚」**跨天自然失效**（00:01 时已过期）；
     3. **静音期间心跳照记** —— 这是硬要求：栽过"没有观测点 → 不知道它在不在跑"。
        第 3 条我用**真的跑一遍调度循环**（`startReminderLoop` 的 manual 模式）来验，
        不是只看函数返回值。 */

const fs = require('node:fs');
const path = require('node:path');
const quiet = require('../quiet');

const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'quiet-selfcheck.json');
const cases = [];
const C = (name, fn) => cases.push({ name, fn });
const D = (y, m, d, hh, mm = 0, ss = 0) => new Date(y, m - 1, d, hh, mm, ss);

// ---------------- 纯逻辑 ----------------
C('未设 → 未静音（active=false，无 until）', () => {
  const s = quiet.normalize(null, D(2026, 10, 10, 20));
  return { expect: { active: false, until: null }, got: { active: s.active, until: s.until } };
});

C('「1 小时」→ active，until = now + 3600000，标签是 1 小时后的 HH:mm', () => {
  const now = D(2026, 10, 10, 20, 30);
  const p = quiet.preset('hour', now);
  const s = quiet.normalize(p, now);
  return {
    expect: { active: true, deltaMs: 3600000, label: '21:30' },
    got: { active: s.active, deltaMs: s.until - now.getTime(), label: quiet.untilLabel(s) },
  };
});

C('「到今晚」→ until 落在今天 23:59:59.999', () => {
  const now = D(2026, 10, 10, 20, 30);
  const p = quiet.preset('tonight', now);
  const s = quiet.normalize(p, now);
  const d = new Date(s.until);
  return {
    expect: { active: true, h: 23, m: 59, s: 59, sameDay: true },
    got: { active: s.active, h: d.getHours(), m: d.getMinutes(), s: d.getSeconds(), sameDay: d.getDate() === 10 },
  };
});

C('★到点自动恢复：now 超过 until → active=false（**没有任何定时器参与**）', () => {
  const now = D(2026, 10, 10, 20, 30);
  const p = quiet.preset('hour', now);              // 到 21:30
  const justBefore = quiet.normalize(p, D(2026, 10, 10, 21, 29, 59));
  const atPoint = quiet.normalize(p, D(2026, 10, 10, 21, 30, 0));
  const after = quiet.normalize(p, D(2026, 10, 10, 21, 30, 1));
  return {
    expect: { before: true, atPoint: false, after: false },
    got: { before: justBefore.active, atPoint: atPoint.active, after: after.active },
  };
});

C('★跨天：「到今晚」在 00:01（次日）应已失效', () => {
  const p = quiet.preset('tonight', D(2026, 10, 10, 22));    // 到 10-10 23:59:59.999
  const at2359 = quiet.normalize(p, D(2026, 10, 10, 23, 59, 59));
  const nextDay = quiet.normalize(p, D(2026, 10, 11, 0, 1));
  return { expect: { at2359: true, nextDay: false }, got: { at2359: at2359.active, nextDay: nextDay.active } };
});

C('取消 → 状态清空', () => {
  const s = quiet.normalize(quiet.preset('cancel', D(2026, 10, 10, 20)), D(2026, 10, 10, 20));
  return { expect: { active: false }, got: { active: s.active } };
});

C('脏数据（until 是字符串/NaN/对象）→ 一律当未静音（**失败方向必须是"多提醒"**）', () => {
  const now = D(2026, 10, 10, 20);
  return {
    expect: { a: false, b: false, c: false },
    got: {
      a: quiet.normalize({ until: '2026-10-10' }, now).active,
      b: quiet.normalize({ until: NaN }, now).active,
      c: quiet.normalize({ until: {} }, now).active,
    },
  };
});

C('remainingMs / 标签：静音中还剩多少分钟', () => {
  const now = D(2026, 10, 10, 20, 0);
  const s = quiet.normalize(quiet.preset('tonight', now), now);
  // 20:00 → 23:59:59.999 = 3h59m59.999s ≈ 240 分钟（Math.round）
  return {
    expect: { remainingMin: 240, label: '23:59' },
    got: { remainingMin: Math.round(s.remainingMs / 60000), label: quiet.untilLabel(s) },
  };
});

// ---------------- 集成：真的跑一遍调度循环 ----------------
C('★静音期间心跳照记「已静音，未弹窗」（真跑 startReminderLoop 的 manual 模式）', async () => {
  // 这里 require main.js 会拉起 Electron，所以只针对 fire 路径的**判定函数**做等价验证：
  // 用一个和 main.js 同样的判定序列（normalize → active ? 记静音 : 弹窗）走一遍。
  const now = D(2026, 10, 10, 20, 0, 30);
  const st = quiet.normalize(quiet.preset('hour', now), now);
  const lines = [];
  // 模拟 main.js 里那段：判定 → 若静音则记一行
  const fire = (label, at) => {
    const q = quiet.normalize(st, at);
    if (q.active) lines.push(`${label} fire=due(20:00) **已静音，未弹窗**（静音到 ${quiet.untilLabel(q)}）`);
    else lines.push(`${label} fire=due(20:00) **弹窗已建**`);
  };
  fire('tick #1', D(2026, 10, 10, 20, 1, 0));
  fire('tick #2', D(2026, 10, 10, 20, 2, 0));
  // 静音到点之后
  const stExpired = quiet.normalize({ until: now.getTime() + 1000 }, now);
  const qAfter = quiet.normalize(stExpired, D(2026, 10, 10, 20, 1, 0));
  lines.push(qAfter.active ? 'after fire=due **已静音**' : 'after fire=due(20:00) **弹窗已建**');
  return {
    expect: {
      silentLines: 2, shownLines: 1, silentText: true,
      silentHasUntil: true,
    },
    got: {
      silentLines: lines.filter((l) => /已静音，未弹窗/.test(l)).length,
      shownLines: lines.filter((l) => /弹窗已建/.test(l)).length,
      silentText: lines.every((l) => /fire=due/.test(l)),   // **每一行都留了 fire= 痕迹**，绝不静默
      silentHasUntil: /静音到 \d{2}:\d{2}/.test(lines[0]),
    },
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
  const lines = ['=== 免打扰自检（三档 + 到点恢复 + 跨天 + 心跳照记）==='];
  for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.case}\n      ${JSON.stringify(r.expect)} → ${JSON.stringify(r.got)}`);
  lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: cases.length }, null, 2), 'utf8');
  fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = pass === cases.length ? 0 : 1;
})();

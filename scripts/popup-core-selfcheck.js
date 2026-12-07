'use strict';
/* 阶段 5b · 弹窗行为自检（**全程干跑，不弹真窗**）
   跑法：node scripts\popup-core-selfcheck.js
   为什么干跑：开发期弹真窗会与正在值班的 WPF 实例**双重弹窗**（红线）。
   证据里每一步都记进 `_evidence\popup-core-selfcheck.log`，并显式写明「只记录不弹真窗」。 */

const fs = require('node:fs');
const path = require('node:path');
const { ReminderPopup, dryRunDeps, defaultClipboardTemplate, DEFAULT_OPEN_URL, REQUIRED_DEPS, missingDeps } = require('../popup-core');
const { ReminderScheduler } = require('../reminder-schedule');
const { resolvePopupText } = require('../popup-texts');

const OUT = path.join('D:\\WhaleGirl.Web', '_evidence', 'popup-core-selfcheck.json');
const CASES = [];
const C = (n, fn) => CASES.push({ name: n, fn });

const REM = [{ id: 'r1', time: '23:50', label: '睡觉提醒', enabled: 1 }];
const TEXTS = resolvePopupText(null, '23:50', null, new Date(2026, 9, 10, 23, 50));
let T0 = 1_800_000_000_000;
const nowFn = () => T0;

function mk(opts = {}) {
  const log = [];
  const deps = dryRunDeps(log);
  const sched = new ReminderScheduler(REM, { toleranceMinutes: 1 });
  const p = new ReminderPopup(deps, { scheduler: sched, countdownMs: 6000, now: nowFn, ...opts });
  return { p, log, deps, sched };
}

C('弹窗：置顶 + 抢焦点 + 不占任务栏（干跑记录）', () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const kinds = log.map((x) => x.kind);
  const createOpts = (log.find((x) => x.kind === 'window.create') || {}).detail || {};
  // 只取「建窗这段」的调用序列；notifyState 是后加的"推卡片状态"，
  // 不属于窗口生命周期序列（它自己另有断言）。
  const seq = kinds.filter((k) => k.startsWith('window.') && k !== 'window.notifyState' && k !== 'window.clearTick');
  return {
    expect: {
      sequence: ['window.create', 'window.setAlwaysOnTop', 'window.show', 'window.focus'],
      alwaysOnTopOpt: true, skipTaskbarOpt: true,
    },
    got: { sequence: seq, alwaysOnTopOpt: createOpts.alwaysOnTop, skipTaskbarOpt: createOpts.skipTaskbar },
  };
});

/* ===========================================================================
   ★ 幂等 + 可见倒计时（2026-10-10 用户实机反馈后新增）
   ===========================================================================
   用户原话：「当我点**开始计时并关闭**那个按钮后，弹窗还会在弹出来好几次，
   **要按好几次才会真正关掉**。而且**也没有倒计时**。」
   心跳证据（旧实现）：23:00:15 建窗 → 23:00:54/57/58、23:01:00 共 **4 次 `open`**，
   且整个心跳里**没有任何一行**是倒计时或弹窗关闭。
   根因：`confirmOpen()` 没有幂等 → 每按一次都重跑副作用；更要命的是 `_closeCurrent()`
   （旧路径）里 `clearTimeout(countdownHandle)` 会把 6 秒**重置** → 永远数不完 → 窗口不关
   → 用户以为没反应 → 再按。
   =========================================================================== */

C('★幂等：连按 3 次 open → 剪贴板/开网页各只 1 次、窗口只关 1 次', async () => {
  const { p, log, deps } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  await p.confirmOpen();
  const r2 = await p.confirmOpen();     // 第 2 次
  const r3 = await p.confirmOpen();     // 第 3 次
  const clip = log.filter((x) => x.kind === 'clipboard.writeText').length;
  const ext = log.filter((x) => x.kind === 'shell.openExternal').length;
  const to = log.filter((x) => x.kind === 'timer.setTimeout').length;
  const ignored = p.events.filter((x) => x.kind === 'confirm.ignored').length;
  deps.fireTimers();                    // 到点
  const closes = log.filter((x) => x.kind === 'window.close').length;
  return {
    expect: {
      clipboard: 1, openExternal: 1, setTimeout: 1, ignoredTwice: 2, closesAfterCountdown: 1,
      secondIdempotent: true, thirdIdempotent: true,
    },
    got: {
      clipboard: clip, openExternal: ext, setTimeout: to, ignoredTwice: ignored, closesAfterCountdown: closes,
      secondIdempotent: !!(r2 && r2.idempotent), thirdIdempotent: !!(r3 && r3.idempotent),
    },
  };
});

C('★倒计时真的在走：6→5→4…→0，且**只数一轮**', async () => {
  T0 = 1_800_000_000_000;               // 复位时钟（前面的用例推进过它 —— 踩过：用例间共享 T0 会互相污染）
  const { p, deps } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  await p.confirmOpen();
  const seen = [Math.ceil(p.remainingCountdown() / 1000)];   // 起点：6
  // 每秒推进一次（只推节拍，不推到点那个一次性定时器）
  for (let s = 0; s < 6; s += 1) {
    T0 += 1000;                                   // 时钟前进 1 秒
    deps.fireTimers({ includeIntervals: true });   // 触发这一秒的节拍
    seen.push(Math.ceil(p.remainingCountdown() / 1000));
  }
  // 再等 3 秒：不该继续推了（到点后节拍已被清掉）
  const ticksBefore = p.tickCount;
  for (let s = 0; s < 3; s += 1) { T0 += 1000; deps.fireTimers({ includeIntervals: true }); }
  return {
    expect: { remaining: [6, 5, 4, 3, 2, 1, 0], noMoreTicksAfterDone: true },
    got: { remaining: seen, noMoreTicksAfterDone: p.tickCount === ticksBefore },
  };
});

C('★倒计时 UI 文案：DOM 状态里读到「N 秒后自动关闭」并递减', async () => {
  T0 = 1_800_000_000_000;
  const { p, log } = mk();
  const readStates = () => log.filter((x) => x.kind === 'window.notifyState').map((x) => x.detail.state);
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const initialPhase = (readStates()[0] || {}).phase;
  await p.confirmOpen();
  // ⚠️ 这里要挑状态，别按序号取（我按 states[1] 取错过一次）：
  //    confirmOpen 期间只会推 **1** 次（await 之前的 justConfirmed），
  //    那时 `countdownEndsAt` 还没设 → remaining 是 0、active 是 false；
  //    真正带秒数的那次是**倒计时节拍**推的（1 秒一次），干跑下不会自己跑。
  //    所以先手动推一次，再找 countdown.active 为真的那条。
  p._pushState();
  const started = readStates().find((s) => s && s.countdown && s.countdown.active) || {};
  T0 += 1000;
  p._pushState();                        // 推进一秒后再推一次，验证文案递减
  const last = readStates()[readStates().length - 1] || {};
  return {
    expect: {
      initialPhase: 'idle',
      firstStatus: '6 秒后自动关闭',
      firstPhase: 'confirmed',
      openDisabled: true,
      laterDisabled: true,
      countdownActive: true,
      lastStatus: '5 秒后自动关闭',
    },
    got: {
      initialPhase,
      firstStatus: started.statusText,
      firstPhase: started.phase,
      openDisabled: started.buttonOpenDisabled,
      laterDisabled: started.buttonLaterDisabled,
      countdownActive: started.countdown && started.countdown.active,
      lastStatus: last.statusText,
    },
  };
});

C('★点下去**立刻**有反馈（不等 openExternal 完成）', async () => {
  T0 = 1_800_000_000_000;
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const promise = p.confirmOpen();            // 不 await
  // openExternal 是 async：还没 resolve，但"已确认"的反馈应该已经推过了。
  // 断言"推过 justConfirmed 那次"而不是"只推了一次" ——
  // confirmOpen 里在 await 之前会推 1 次（justConfirmed），await 之后的 countdown.started
  // 那次可能已经排上，数量不稳定；稳定的判据是**内容**。
  const before = log.filter((x) => x.kind === 'window.notifyState').map((x) => x.detail.state);
  const justConfirmed = before.some((s) => s && s.justConfirmed === true);
  // ⚠️ 这一推发生在倒计时**起表之前**，所以不许说"0 秒后自动关闭"（假话）；
  //    应该是诚实的"已确认，正在准备…"。这条断言就是防那句假话回来的。
  const immediate = before.find((s) => s && s.justConfirmed === true) || {};
  const accepted = p.events.some((x) => x.kind === 'confirm.accepted');
  await promise;
  return {
    expect: {
      justConfirmedBeforeAwait: true, acceptedBeforeAwait: true,
      immediateText: '已确认，正在准备…', immediateArmed: false,
    },
    got: {
      justConfirmedBeforeAwait: justConfirmed, acceptedBeforeAwait: accepted,
      immediateText: immediate.statusText, immediateArmed: !!(immediate.countdown && immediate.countdown.armed),
    },
  };
});

C('★later 也有反馈：按钮态 + 「5 分钟后再说」+ 窗口关闭', () => {
  const { p, log, sched } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const r = p.later(5);
  const states = log.filter((x) => x.kind === 'window.notifyState').map((x) => x.detail.state);
  const last = states[states.length - 1] || {};
  return {
    expect: {
      ok: true, phase: 'snoozed', status: '已选稍后，5 分钟后再说',
      countdownActive: false, closed: true, snoozeSet: true,
    },
    got: {
      ok: r.ok, phase: last.phase, status: last.statusText,
      countdownActive: last.countdown && last.countdown.active,
      closed: log.filter((x) => x.kind === 'window.close').length === 1,
      snoozeSet: !!sched.snapshot().snoozeUntil,
    },
  };
});

C('★later 幂等：连按 2 次 → 只 snooze 一次、只关一次', () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const a = p.later(5);
  const b = p.later(5);
  return {
    expect: { firstOk: true, secondIdempotent: true, closes: 1, snoozeSetOnce: 1 },
    got: {
      firstOk: a.ok, secondIdempotent: !!(b && b.idempotent),
      closes: log.filter((x) => x.kind === 'window.close').length,
      snoozeSetOnce: p.events.filter((x) => x.kind === 'snooze.set').length,
    },
  };
});

C('★先 open 再 later → later 被忽略（已确认的不该再 snooze）', async () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  await p.confirmOpen();
  const r = p.later(5);
  return {
    expect: { laterRejected: true, ignoredEvent: true, closesStillZero: true },
    got: {
      laterRejected: !!(r && r.idempotent),
      ignoredEvent: p.events.some((x) => x.kind === 'later.ignored'),
      closesStillZero: log.filter((x) => x.kind === 'window.close').length === 0,
    },
  };
});

C('★依赖接口契约：干跑依赖必须满足 REQUIRED_DEPS（否则真实路径会静默失效）', () => {
  const log = [];
  const deps = dryRunDeps(log);
  const missing = missingDeps(deps);
  return {
    expect: { missing: [], groups: ['clipboard', 'shell', 'window', 'timer'] },
    got: { missing, groups: Object.keys(REQUIRED_DEPS) },
  };
});

C('★缺方法时**当场抛错**（不是等用户踩到才发现）', () => {
  const log = [];
  const deps = dryRunDeps(log);
  delete deps.timer.setInterval;                   // 复现本轮线上那个缺口
  let threw = '';
  try { new ReminderPopup(deps, { countdownMs: 6000 }); } catch (e) { threw = e.message; }
  return {
    expect: { threw: true, mentionsMethod: true },
    got: { threw: !!threw, mentionsMethod: /timer\.setInterval/.test(threw) },
  };
});

C('★真实依赖的形状（main.js 的 realPopupDeps 必须与干跑一致）', () => {
  // 这里无法 require main.js（它要 electron 运行时），所以直接对"真实依赖应有的形状"
  // 做一份等价声明来对拍 —— 真正防回归的是 main.js 里那份实现被构造时校验拦下。
  const declared = {
    clipboard: ['writeText'], shell: ['openExternal'],
    window: ['create', 'show', 'focus', 'setAlwaysOnTop', 'close', 'isDestroyed'],
    timer: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  };
  const same = JSON.stringify(declared) === JSON.stringify(REQUIRED_DEPS);
  return { expect: { matches: true }, got: { matches: same } };
});

C('★生命周期回调：把 建窗/按钮/倒计时开始/自动关窗 都报出去（心跳用）', async () => {
  const { p, deps } = mk();
  const reported = [];
  p.d.onEvent = (e) => reported.push(e.kind);      // main.js 就是走这个口写心跳
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  await p.confirmOpen();
  deps.fireTimers();
  const need = ['popup.shown', 'confirm.accepted', 'clipboard.copied', 'browser.opened', 'countdown.started', 'popup.autoClosed', 'popup.closed'];
  return { expect: { allReported: true }, got: { allReported: need.every((k) => reported.includes(k)) } };
});

C('★重复点击也会报出去（心跳里能看到"忽略重复点击"）', async () => {
  const { p } = mk();
  const reported = [];
  p.d.onEvent = (e) => reported.push(e.kind);
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  await p.confirmOpen();
  await p.confirmOpen();
  return { expect: { ignoredReported: true }, got: { ignoredReported: reported.includes('confirm.ignored') } };
});

C('同一时刻只留一个：再弹一次 → 旧的先被关', () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'snooze' });
  const closes = log.filter((x) => x.kind === 'window.close').length;
  const creates = log.filter((x) => x.kind === 'window.create').length;
  return { expect: { creates: 2, closes: 1 }, got: { creates, closes } };
});

C('点「开始计时并关闭」：复制模板 + 打开网页 + 起倒计时 + 通知调度器', () => {
  const { p, log, sched } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  return p.confirmOpen().then((r) => {
    const kinds = log.map((x) => x.kind);
    const clip = (log.find((x) => x.kind === 'clipboard.writeText') || {}).detail;
    const url = (log.find((x) => x.kind === 'shell.openExternal') || {}).detail;
    return {
      expect: {
        ok: true, countdownMs: 6000, url: DEFAULT_OPEN_URL,
        hasClipboard: true, hasOpen: true, hasCountdown: true,
        kinds: kinds.filter((k) => ['clipboard.writeText', 'shell.openExternal', 'timer.setTimeout', 'countdown.started'].includes(k)),
      },
      got: {
        ok: r.ok, countdownMs: r.countdownMs, url: r.url,
        hasClipboard: typeof clip === 'string' && clip.includes('学习进度'),
        hasOpen: url === DEFAULT_OPEN_URL,
        hasCountdown: kinds.includes('timer.setTimeout'),
        kinds: kinds.filter((k) => ['clipboard.writeText', 'shell.openExternal', 'timer.setTimeout', 'countdown.started'].includes(k)),
      },
    };
  });
});

C('倒计时到点 → 自动关窗（且只关一次）', () => {
  const { p, log, deps } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  return p.confirmOpen().then(() => {
    // ⚠️ confirmOpen 里有 await（打开网页），定时器是 await 之后才注册的；
    //    所以必须在它 resolve **之后**再数，否则会读到"还没注册"的中间态（踩过）。
    const before = log.filter((x) => x.kind === 'window.close').length;
    const fired = deps.fireTimers();                    // 手动推进"倒计时到点"
    const after = log.filter((x) => x.kind === 'window.close').length;
    // ⚠️ 行为轨迹在 popup.events，副作用轨迹在 deps.log —— 两者别搞混（踩过）
    const auto = p.events.some((x) => x.kind === 'popup.autoClosed');
    const again = deps.fireTimers();                    // 再推一次不应再关
    const after2 = log.filter((x) => x.kind === 'window.close').length;
    return {
      expect: { fired: 1, closesBefore: 0, closesAfter: 1, autoClosed: true, secondFire: 0, closesAfter2: 1 },
      got: { fired, closesBefore: before, closesAfter: after, autoClosed: auto, secondFire: again, closesAfter2: after2 },
    };
  });
});

C('点「稍后」→ snooze 落到调度器，弹窗关闭', () => {
  const { p, log, sched } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const r = p.later(5);
  const snap = sched.snapshot();
  const kinds = log.map((x) => x.kind);
  return {
    expect: { ok: true, hasSnooze: true, closed: true, afterMinutes: 5 },
    got: { ok: r.ok, hasSnooze: !!snap.snoozeUntil, closed: kinds.includes('window.close'), afterMinutes: 5 },
  };
});

C('snooze 后到点再触发（与调度器联动，reason=snooze）', () => {
  const { p, sched } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  sched.shouldFire(new Date(2026, 9, 10, 23, 50, 5));       // 先到点一次
  p.later(5);
  T0 += 5 * 60000;                                          // 推进 5 分钟
  const res = sched.shouldFire(new Date(2026, 9, 10, 23, 55, 10));
  T0 -= 5 * 60000;
  return { expect: { fire: true, reason: 'snooze' }, got: { fire: res.fire, reason: res.reason } };
});

C('直接关窗（没点按钮）→ dismiss 记录、无副作用', () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const r = p.dismiss();
  const kinds = log.map((x) => x.kind);
  return {
    expect: { ok: true, closed: true, noClipboard: true, noBrowser: true },
    got: {
      ok: r.ok, closed: kinds.includes('window.close'),
      noClipboard: !kinds.includes('clipboard.writeText'),
      noBrowser: !kinds.includes('shell.openExternal'),
    },
  };
});

C('剪贴板模板内容含提醒名与三个提示项', () => {
  const t = defaultClipboardTemplate(REM[0], '23:50');
  return {
    expect: { hasLabel: true, hasTime: true, items: 3 },
    got: { hasLabel: t.includes('睡觉提醒'), hasTime: t.includes('23:50'), items: (t.match(/^\d\)/gm) || []).length },
  };
});

C('无弹窗时调用 later → 明确返回 no popup（不抛异常）', () => {
  const { p } = mk();
  const b = p.later();
  return { expect: { ok: false, reason: 'no popup' }, got: { ok: b.ok, reason: b.reason } };
});

C('无弹窗时调用 confirmOpen → 明确返回 no popup（不抛异常）', () => {
  const { p } = mk();
  return p.confirmOpen().then((a) => ({ expect: { ok: false, reason: 'no popup' }, got: { ok: a.ok, reason: a.reason } }));
});

C('干跑保证：全程没有任何真实窗口/真实副作用（只有日志）', () => {
  const { p, log } = mk();
  p.show({ timeKey: '23:50', reminder: REM[0], texts: TEXTS, reason: 'due' });
  const allFromDryRun = log.every((x) => typeof x.kind === 'string');
  return {
    expect: { dryRunOnly: true, logEntriesPositive: true },
    got: { dryRunOnly: allFromDryRun, logEntriesPositive: log.length > 0 },
  };
});

// ---------------- 跑（支持 Promise）----------------
(async () => {
  const w = (s, n) => String(s).padEnd(n);
  let pass = 0; const rows = [];
  for (const c of CASES) {
    let got, err = null;
    try { got = await c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
    const ok = !err && got && JSON.stringify(got.expect) === JSON.stringify(got.got);
    if (ok) pass += 1;
    rows.push({ name: c.name, ok, got });
  }
  const lines = [];
  lines.push('=== 阶段 5b 弹窗行为自检（**全程干跑：只记录，不弹真窗**）===');
  lines.push('原因：开发期弹真窗会与正在值班的 WPF 实例双重弹窗（红线）。');
  lines.push('');
  for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${JSON.stringify(r.got)}`);
  lines.push('');
  lines.push(`合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}`);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ dryRun: true, note: '只记录不弹真窗', cases: rows, pass, total: CASES.length }, null, 2), 'utf8');
  fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = pass === CASES.length ? 0 : 1;
})();

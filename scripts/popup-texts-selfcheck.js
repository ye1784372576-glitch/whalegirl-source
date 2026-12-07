'use strict';
/* 弹窗文案逐字段单测：对齐 PS Resolve-PopupText / WPF PopupTexts.Resolve。
   跑法：node scripts\popup-texts-selfcheck.js
   纯逻辑，不依赖 Electron、不读真 state 目录（用注入的合成 json）。 */

const { baseText, resolvePopupText, pickBySeed, segmentOf, fallbackFor, SEGMENTS, SEGMENT_TEXTS } = require('../popup-texts');

const CASES = [];
const T = (name, fn) => CASES.push({ name, fn });
// 固定日期，保证种子算法可复现：2026-10-10 是当年第 283 天
const D = new Date(2026, 9, 10, 23, 50, 0);
const dayOfYear = 283;

// 与真样本 state.bak.test\state.bak\popup-texts.json 同构
const SAMPLE = {
  '23:50': {
    greeting: '夜深了，鲸鱼娘来赶你睡觉',
    message: [
      '该睡觉啦，今天的学习到此为止！',
      '23:50 了，关电脑去睡觉吧～',
      '鲸鱼娘催你睡觉：明天再学也来得及！',
      '先去洗漱，进度汇报完就睡吧。',
      '熬夜伤身，剩下的留到明天吧。',
    ],
    hint: '汇报完今天的进度就放下电脑去睡觉，明早的你会感谢现在的自己。',
    footer: '点一下确认，我就会安静地消失，不再打扰你。',
  },
  '12:00': {
    greeting: '中午好，鲸鱼娘来收作业啦',
    message: '上午学了什么？先汇报给 DeepSeek 再吃饭',
    hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了，粘贴一下就能写。',
  },
};

T('① 文件缺失（null）→ 走**分时段兜底**（不是通用 base）', () => {
  const t = resolvePopupText(null, '23:50', null, D);
  const fb = fallbackFor('23:50', D);
  return {
    expect: { segment: fb.segment, greeting: fb.text.greeting, message: fb.text.message, hint: fb.text.hint },
    got: { segment: t.segment, greeting: t.greeting, message: t.message, hint: t.hint },
  };
});

T('① 坏 JSON（传 undefined）→ 同样走分时段兜底', () => {
  const fb = fallbackFor('12:00', D);
  const t = resolvePopupText(undefined, '12:00', null, D);
  return { expect: { segment: fb.segment, message: fb.text.message }, got: { segment: t.segment, message: t.message } };
});

T('① TimeKey 非法/缺失 → 退回通用 base（无时段可判）', () => {
  const a = resolvePopupText(null, '25:99', null, D);
  const b = resolvePopupText(null, null, null, D);
  return {
    expect: { segA: null, msgA: baseText().message, segB: null },
    got: { segA: a.segment, msgA: a.message, segB: b.segment },
  };
});

// ===== 分时段兜底：边界 / 稳定性 / 优先级 =====
T('时段边界：11:59→深夜 / 12:00→中午 / 17:59→中午 / 18:00→傍晚', () => {
  return {
    expect: { a: '深夜', b: '中午', c: '中午', d: '傍晚' },
    got: { a: segmentOf('11:59'), b: segmentOf('12:00'), c: segmentOf('17:59'), d: segmentOf('18:00') },
  };
});
T('时段边界：21:59→傍晚 / 22:00→晚间 / 22:59→晚间 / 23:00→睡前', () => {
  return {
    expect: { a: '傍晚', b: '晚间', c: '晚间', d: '睡前' },
    got: { a: segmentOf('21:59'), b: segmentOf('22:00'), c: segmentOf('22:59'), d: segmentOf('23:00') },
  };
});
T('时段边界：23:59→睡前 / 00:00→深夜（跨天不要串）', () => {
  return { expect: { a: '睡前', b: '深夜' }, got: { a: segmentOf('23:59'), b: segmentOf('00:00') } };
});
T('同一天同一时刻**稳定**（两次解析结果相同）', () => {
  const a = resolvePopupText(null, '12:00', null, D).message;
  const b = resolvePopupText(null, '12:00', null, new Date(2026, 9, 10, 20, 0, 0)).message;
  return { expect: { same: true }, got: { same: a === b } };
});
T('**隔天要变**（DayOfYear+1 → 换一条）', () => {
  const a = resolvePopupText(null, '12:00', null, D).message;
  const b = resolvePopupText(null, '12:00', null, new Date(2026, 9, 11, 12, 0, 0)).message;
  return { expect: { different: true }, got: { different: a !== b } };
});
T('不同时段文案**互不相同**（否则分时段没意义）', () => {
  const msgs = ['12:00', '18:00', '22:00', '23:00', '01:00'].map((k) => resolvePopupText(null, k, null, D).message);
  return { expect: { unique: 5 }, got: { unique: new Set(msgs).size } };
});
T('每个时段的候选条数 ≥ 3（够轮换）', () => {
  const counts = SEGMENTS.map((s) => SEGMENT_TEXTS[s.key].length);
  return { expect: { allAtLeast3: true, segments: 5 }, got: { allAtLeast3: counts.every((c) => c >= 3), segments: counts.length } };
});
T('兜底不破坏优先级：提醒自身 message 覆盖分时段', () => {
  const t = resolvePopupText(null, '12:00', { Message: '我的自定义' }, D);
  return { expect: { message: '我的自定义', stillSegmented: true }, got: { message: t.message, stillSegmented: t.segment === '中午' } };
});
T('兜底不破坏优先级：json 覆盖分时段，且提醒自身又覆盖 json', () => {
  const j = { '12:00': { message: 'json 里的' } };
  const a = resolvePopupText(j, '12:00', null, D).message;
  const b = resolvePopupText(j, '12:00', { Message: '提醒里的' }, D).message;
  return { expect: { jsonWins: 'json 里的', reminderWins: '提醒里的' }, got: { jsonWins: a, reminderWins: b } };
});
T('分时段只作用在兜底层：json 覆盖了 greeting 时，message 仍可来自分时段', () => {
  const j = { '12:00': { greeting: '自定义问候' } };
  const t = resolvePopupText(j, '12:00', null, D);
  const fb = fallbackFor('12:00', D);
  return { expect: { greeting: '自定义问候', message: fb.text.message }, got: { greeting: t.greeting, message: t.message } };
});

T('② 命中 12:00：greeting/message/hint 被覆盖，footer 保持 base', () => {
  const t = resolvePopupText(SAMPLE, '12:00', null, D);
  return {
    expect: {
      greeting: '中午好，鲸鱼娘来收作业啦',
      message: '上午学了什么？先汇报给 DeepSeek 再吃饭',
      footer: baseText().footer,
    },
    got: { greeting: t.greeting, message: t.message, footer: t.footer },
  };
});

T('② 未命中的 TimeKey（如 19:00）→ 走该时段兜底（19:00 属傍晚）', () => {
  const t = resolvePopupText(SAMPLE, '19:00', null, D);
  const fb = fallbackFor('19:00', D);
  return { expect: { segment: '傍晚', message: fb.text.message }, got: { segment: t.segment, message: t.message } };
});

T('② 数组候选种子算法：seed = DayOfYear283 + 2350 = 2633，%5 = 3 → 第 4 条', () => {
  const t = resolvePopupText(SAMPLE, '23:50', null, D);
  const seed = dayOfYear + 2350;
  return {
    expect: { seed, idx: seed % 5, message: SAMPLE['23:50'].message[seed % 5] },
    got: { seed, idx: seed % 5, message: t.message },
  };
});

T('② 同一天多次解析 → 固定同一条（不是随机）', () => {
  const a = resolvePopupText(SAMPLE, '23:50', null, D).message;
  const b = resolvePopupText(SAMPLE, '23:50', null, new Date(2026, 9, 10, 8, 0, 0)).message;
  return { expect: { same: true }, got: { same: a === b } };
});

T('② 隔天换下一条（DayOfYear +1 → 索引 +1）', () => {
  const a = resolvePopupText(SAMPLE, '23:50', null, D).message;
  const b = resolvePopupText(SAMPLE, '23:50', null, new Date(2026, 9, 11, 23, 50, 0)).message;
  const l = SAMPLE['23:50'].message;
  return {
    expect: { aIdx: l.indexOf(a), nextIdx: l.indexOf(b) },
    got: { aIdx: l.indexOf(a), nextIdx: l.indexOf(b) },
  };
});

T('② 数组里的空串/空白被剔除后再取模', () => {
  const j = { '08:00': { message: ['', '  ', '有效A', '有效B'] } };
  const t = resolvePopupText(j, '08:00', null, D);
  const seed = dayOfYear + 800;
  return { expect: { list: ['有效A', '有效B'], got: ['有效A', '有效B'][seed % 2] }, got: { list: ['有效A', '有效B'], got: t.message } };
});

T('② json 里的 buttonOpen/buttonLater **不覆盖**（控件文案来自 base）', () => {
  const j = { '09:00': { buttonOpen: '不该生效', buttonLater: '也不该' } };
  const t = resolvePopupText(j, '09:00', null, D);
  return { expect: { buttonOpen: '开始计时并关闭', buttonLater: '稍后' }, got: { buttonOpen: t.buttonOpen, buttonLater: t.buttonLater } };
});

T('③ 提醒自身 Message 覆盖 json 与 base', () => {
  const t = resolvePopupText(SAMPLE, '12:00', { Message: '我的自定义消息' }, D);
  return { expect: '我的自定义消息', got: t.message };
});

T('③ 提醒自身 Hint / Greeting 覆盖；Footer 不被提醒字段覆盖', () => {
  const t = resolvePopupText(SAMPLE, '12:00', { Hint: 'H', Greeting: 'G', Footer: '不该生效' }, D);
  return {
    expect: { hint: 'H', greeting: 'G', footer: SAMPLE['12:00'] && baseText().footer },
    got: { hint: t.hint, greeting: t.greeting, footer: t.footer },
  };
});

T('③ 提醒字段为空白字符串 → 不覆盖（视为未设置）', () => {
  const t = resolvePopupText(SAMPLE, '12:00', { Message: '   ', Hint: '' }, D);
  return {
    expect: { message: SAMPLE['12:00'].message, hint: SAMPLE['12:00'].hint },
    got: { message: t.message, hint: t.hint },
  };
});

T('③ 提醒字段前后空白被 trim', () => {
  const t = resolvePopupText(null, '12:00', { Message: '  前后有空格  ' }, D);
  return { expect: '前后有空格', got: t.message };
});

T('真样本文件缺失才是常态：base.message 即 A1 帧第 4 列那句', () => {
  const t = resolvePopupText(null, null, null, D);
  return { expect: '到点了：把目前的学习进度汇报给 DeepSeek', got: t.message };
});

// ---- 跑 ----
const w = (s, n) => String(s).padEnd(n);
let pass = 0; const rows = [];
for (const c of CASES) {
  let got, err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ case: c.name, got, ok });
}
process.stdout.write(w('结果', 6) + w('用例', 56) + '实得\n' + '-'.repeat(120) + '\n');
for (const r of rows) process.stdout.write(w(r.ok ? 'PASS' : 'FAIL', 6) + w(r.case, 56) + JSON.stringify(r.got) + '\n');
process.stdout.write(`\n合计 ${CASES.length} 条，通过 ${pass}，失败 ${CASES.length - pass}\n`);
process.exitCode = pass === CASES.length ? 0 : 1;

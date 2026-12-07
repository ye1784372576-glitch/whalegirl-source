'use strict';

/* ===========================================================================
   弹窗文案解析 —— 逐字段对齐 WPF 线 Core\PopupTexts.cs 与 PS 线
   ui\WhaleGirl.ReminderPopup.ps1:25-74 的 Get-PopupTexts / Resolve-PopupText
   ===========================================================================
   优先级（低 → 高）：
     ① 内置 base 文案
     ② state\popup-texts.json 里按 **TimeKey**（'HH:mm'）命中的节点，覆盖
        greeting / message / hint / footer（**不含 buttonOpen / buttonLater** ——
        这两个是控件文案，PS/WPF 都不从 json 覆盖）
     ③ 提醒自身字段 Message / Hint / Greeting 再覆盖一层（注意：**不含 Footer**，
        且顺序是 Message → Hint → Greeting）

   数组候选的种子算法（PS:59 / C#:114 逐字）：
     seed = 当天 DayOfYear + int(TimeKey 去掉冒号)
     取 list[seed % list.Count]
   → 同一天固定一条、隔天换下一条。**必须与两边一致**，否则同一时刻两边显示的
     文案会不同（双重弹窗期尤其明显）。

   ⚠️ 实机事实：真 `state\` 目录里**没有** popup-texts.json
     （只有 state.bak.test\state.bak\popup-texts.json 那份样本），
     所以「文件缺失 → 用内置 base」才是**常态路径**，本模块的兜底是主路径不是边角。
   =========================================================================== */

/** 内置兜底文案（ReminderPopup.ps1:42-49 的 $base，逐字）。 */
function baseText() {
  return {
    greeting: '嗨，学习辛苦啦！',
    message: '到点了：把目前的学习进度汇报给 DeepSeek',
    hint: '浏览器会自动打开 DeepSeek 网页版，汇报模板也已复制到剪贴板，粘贴一下就能接着写。',
    footer: '需要你点一下按钮确认，才会开始倒计时并自动关闭。',
    buttonOpen: '开始计时并关闭',
    buttonLater: '稍后',
  };
}

const OVERRIDE_KEYS = ['greeting', 'message', 'hint', 'footer'];

/**
 * 数组候选选一条（口径**向 PS 对齐**，`Resolve-PopupText` 的种子算法）：
 *   seed = 当天 DayOfYear + int(TimeKey 去掉冒号)，取 list[seed % count]
 * → 同一天同一时刻稳定，隔天换一条。**不要自创第二套**。
 * @param {any[]} list
 * @param {string} timeKey 'HH:mm'
 * @param {Date} now 便于自检注入固定日期
 */
function pickBySeed(list, timeKey, now = new Date()) {
  if (!Array.isArray(list) || !list.length) return '';
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now - start) / 86400000);
  const n = Number(String(timeKey || '').replace(/:/g, ''));
  const seed = dayOfYear + (Number.isFinite(n) ? n : 0);
  return String(list[seed % list.length]);
}

/* ===========================================================================
   兜底层 —— **分时段**文案（2026-10-10 新增）
   ===========================================================================
   背景：真库里 `message`/`hint`/`greeting` **全是空串**（那是用户的库，不许改），
   所以十条提醒弹出来的文案**逐字一样**。用户每天唯一真正会看到的就是这个弹窗，
   一样就白弹了。

   ⚠️ 这一层**只作用在"兜底"**，优先级绝不许乱：
       json 按 TimeKey 覆盖  →  提醒自身 message/hint/greeting 覆盖  →  **兜底（本表）**
   也就是说：json 或提醒里给了值就一切照旧，本层只在没人给值时才出面。
   **不是**新加一层优先级。

   时段边界（半开区间 [start, end)，跨天采用 >= 24 的比较）：
       中午   [12:00, 18:00)
       傍晚   [18:00, 22:00)
       晚间   [22:00, 23:00)
       睡前   [23:00, 24:00)
       深夜   [00:00, 12:00)
   于是 11:59→深夜/12:00→中午、17:59→中午/18:00→傍晚、23:59→睡前/00:00→深夜。

   选条口径**向 PS 对齐，不自创第二套**：`seed = 当天 DayOfYear + int(TimeKey 去冒号)`，
   取 `list[seed % count]` —— 同一天同一时刻稳定，隔天换一条。
   =========================================================================== */

const SEGMENTS = [
  { key: '中午', from: 12 * 60, to: 18 * 60 },
  { key: '傍晚', from: 18 * 60, to: 22 * 60 },
  { key: '晚间', from: 22 * 60, to: 23 * 60 },
  { key: '睡前', from: 23 * 60, to: 24 * 60 },
  { key: '深夜', from: 0, to: 12 * 60 },
];

/** 时段兜底文案：语气与原来的 base 一致（直接、简短、带督促感），不用流水句。 */
const SEGMENT_TEXTS = {
  中午: [
    { greeting: '中午好', message: '上午到这儿了：把进度汇报给 DeepSeek 再去吃饭', hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了，粘贴一下就能写。' },
    { greeting: '到饭点了', message: '先花两分钟汇报上午学了什么，再吃饭', hint: '已复制模板；贴到 DeepSeek 里补两句就行。' },
    { greeting: '上午收工', message: '上午学了什么？汇报给 DeepSeek 再休息', hint: '打开的就是 DeepSeek 网页版，模板已经在剪贴板。' },
    { greeting: '中午了', message: '上午的进度汇报一下，别攒着', hint: '浏览器已打开，粘贴即写。' },
  ],
  傍晚: [
    { greeting: '傍晚了', message: '把今天到现在的进度汇报给 DeepSeek', hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了，粘贴一下就能写。' },
    { greeting: '天黑了', message: '下午这一段学了什么？汇报给 DeepSeek', hint: '已复制模板，贴上去补两句就好。' },
    { greeting: '傍晚到', message: '先汇报进度，再去吃晚饭', hint: '打开的就是 DeepSeek 网页版，模板在剪贴板里。' },
    { greeting: '歇一会儿', message: '把下午的收获写给 DeepSeek 看看', hint: '浏览器已打开，粘贴即写。' },
  ],
  晚间: [
    { greeting: '晚上好', message: '这一小时学了什么？汇报给 DeepSeek', hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了。' },
    { greeting: '整点了', message: '停下来两分钟，把进度汇报给 DeepSeek', hint: '已复制模板，贴上去就能接着写。' },
    { greeting: '晚间打卡', message: '把刚才那段学习汇报给 DeepSeek', hint: '打开的就是 DeepSeek 网页版。' },
  ],
  睡前: [
    { greeting: '快到点了', message: '今天的进度收个尾，汇报给 DeepSeek', hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了。' },
    { greeting: '快睡了', message: '把今天学完的东西写两句给 DeepSeek', hint: '已复制模板；写完就去洗漱。' },
    { greeting: '今天最后一程', message: '把今天的进度汇报掉，别留到明天', hint: '打开的就是 DeepSeek 网页版，粘贴即写。' },
  ],
  深夜: [
    { greeting: '夜深了', message: '就到这儿吧，把今天的进度汇报完去睡', hint: '汇报完就关电脑，明早的你会谢谢现在的自己。' },
    { greeting: '该睡了', message: '今天到此为止：汇报给 DeepSeek，然后睡觉', hint: '浏览器会自动打开 DeepSeek 网页版，模板也复制好了。' },
    { greeting: '很晚了', message: '最后一步：把今天的进度汇报给 DeepSeek', hint: '写完就去睡，别再开新的。' },
  ],
};

function toMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm == null ? '' : hhmm).trim());
  if (!m) return null;
  const h = Number(m[1]); const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** 时间点 → 时段名；非法或缺失 → null（调用方退回通用 base）。 */
function segmentOf(timeKey) {
  const mins = toMinutes(timeKey);
  if (mins === null) return null;
  const hit = SEGMENTS.find((s) => mins >= s.from && mins < s.to);
  return hit ? hit.key : null;
}

/**
 * 该时段按种子选出的**一条**兜底文案。
 * ⚠️ 注意 SEGMENT_TEXTS 里是**对象**而不是字符串 —— `pickBySeed` 只负责取模取元素
 * （它返回 `String(list[i])`，对对象会得到 "[object Object]"），
 * 所以这里用同一套种子算术**自己取下标**，保持"同一天稳定、隔天变化"的口径一致。
 */
function fallbackFor(timeKey, now = new Date()) {
  const seg = segmentOf(timeKey);
  if (!seg) return null;
  const list = SEGMENT_TEXTS[seg];
  if (!Array.isArray(list) || !list.length) return null;
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now - start) / 86400000);
  const n = Number(String(timeKey || '').replace(/:/g, ''));
  const seed = dayOfYear + (Number.isFinite(n) ? n : 0);
  return { segment: seg, index: seed % list.length, text: list[seed % list.length] };
}

/**
 * @param {object|null} popupTexts 已解析的 popup-texts.json（null = 文件缺失/坏 JSON）
 * @param {string|null} timeKey    'HH:mm'
 * @param {object|null} reminder   提醒行（Message/Hint/Greeting 字段）
 * @param {Date} now               便于自检
 */
function resolvePopupText(popupTexts, timeKey, reminder = null, now = new Date()) {
  // ① 兜底起点：**先**用分时段文案（有就给），没有才退回通用 base
  const fb = fallbackFor(timeKey, now);
  const t = fb ? { ...baseText(), greeting: fb.text.greeting, message: fb.text.message, hint: fb.text.hint } : baseText();
  t.segment = fb ? fb.segment : null;

  // ② json 覆盖
  if (popupTexts && typeof popupTexts === 'object' && timeKey
      && Object.prototype.hasOwnProperty.call(popupTexts, timeKey)) {
    const node = popupTexts[timeKey];
    if (node && typeof node === 'object') {
      for (const k of OVERRIDE_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
        const v = node[k];
        let resolved = '';
        if (Array.isArray(v)) {
          const list = v.filter((x) => x != null && String(x).trim() !== '').map((x) => String(x));
          if (list.length) resolved = pickBySeed(list, timeKey, now);
        } else if (v != null && String(v).trim() !== '') {
          resolved = String(v);
        }
        if (resolved.length === 0) continue;
        t[k] = resolved;
      }
    }
  }

  // ③ 提醒自身字段覆盖（最后、最高）
  if (reminder) {
    const nonEmpty = (x) => x != null && String(x).trim() !== '';
    if (nonEmpty(reminder.Message)) t.message = String(reminder.Message).trim();
    if (nonEmpty(reminder.Hint)) t.hint = String(reminder.Hint).trim();
    if (nonEmpty(reminder.Greeting)) t.greeting = String(reminder.Greeting).trim();
  }

  return t;
}

module.exports = {
  baseText, resolvePopupText, pickBySeed, OVERRIDE_KEYS,
  segmentOf, fallbackFor, SEGMENTS, SEGMENT_TEXTS,
};

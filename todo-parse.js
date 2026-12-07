'use strict';

/* ===========================================================================
   todo-parse.js —— 待办输入的「快速语法」
   （双环境模块：Node 可 require / 页面挂 window.WGTodoParse）
   ===========================================================================
   为什么要有它：
     记待办的动作必须**短**。如果每加一条都要点三个控件（日期/优先级/分类），
     用户就会懒得记 —— 而"懒得记"等于这个功能白做。
     参照 Todoist / Things / TickTick 的共同做法：**一行字里就把元信息说完**。

   语法（都能混在一行里）：
     明天 交电费               → 截止日期
     交电费 下周三              → 截止日期
     周五前交作业               → 截止日期
     3 天后 打电话              → 截止日期
     11月25日 交材料            → 截止日期
     交电费 !!                  → 紧急（priority=2）
     交电费 !                   → 重要（priority=1）
     交电费 @生活               → 分类
     写待办页 #开发             → 分类（# 也认，很多人习惯打成标签）

   🔴 一条铁律：**解析出来的部分从标题里删掉，但删不干净的绝不硬删。**
     规则是：只在"该片段能独立成词"时才删（前后是空白或字符串边界）。
     做不到就保留原文，宁可标题啰嗦，也不要标题被啃坏。

   ⚠️ 相对日的口径统一走本地日历（与 stats.js / todo-store.js 的 todayLocal 同源）。
     否则 23:30 记的"明天"会变成 UTC 的明天，差一天。
   =========================================================================== */

// ⚠️ 整个实现包在 IIFE 里：本文件与 renderer/app.js 共用同一个全局词法作用域
//    （都是经典 script 标签，不是 module）。顶层 const pad2 / todayLocal 会和
//    app.js 的同名声明撞车，而 “Identifier has already been declared” 是
//    **解析期错误** —— 整个 app.js 一行都不会执行，界面却只是没反应。
//    （2026-11-21 实测踩到：--tab 切换静默失败、window.__setTab 为 undefined。）
const WGTodoParseImpl = (() => {
const pad2 = (n) => String(n).padStart(2, '0');
const TODO_DAY_START_HOUR = 4;

function todayLocal(now = new Date()) {
  const shift = now.getHours() < TODO_DAY_START_HOUR ? 1 : 0;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - shift);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function addDays(dayStr, delta) {
  const p = String(dayStr).split('-').map(Number);
  const dt = new Date(p[0], p[1] - 1, p[2]);
  dt.setDate(dt.getDate() + delta);
  return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
}

/** 周几（周一=1 … 周日=7） */
function weekdayOf(dayStr) {
  const p = String(dayStr).split('-').map(Number);
  const n = new Date(p[0], p[1] - 1, p[2]).getDay();
  return n === 0 ? 7 : n;
}

const WEEK_CN = {
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7, '七': 7,
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
};

/**
 * 解析一行输入。
 * @param {string} raw 用户敲的原文
 * @param {Date} now
 * @returns {{title:string, due:string|null, priority:number, tag:string|null, hints:string[]}}
 *   hints = 命中了哪些片段（给界面做"我这样理解了对吗"的提示，不静默）
 */
function parse(raw, now = new Date()) {
  const src = String(raw == null ? '' : raw);
  let text = src;
  const today = todayLocal(now);
  let due = null;
  let priority = 0;
  let tag = null;
  let urgent = false;
  const hints = [];

  // ── 0) 重复词（2026-11-22）：背单词这种每天要做的事 ────────────────
  // ⚠️ 必须在日期解析**之前**：'每周一' 会被下面的周几规则抢走（匹配成「每一」），
  //    而 '每天' 也可能被当成别的片段。先认出来并删掉，标题才干净。
  let repeat = null;
  {
    const rules = [
      // ⚠️ 「天天向上」里的「天天」不是规则词——后面紧跟中文时按词内处理，
      //    只有后面是空白/标点/结尾才算（与 cut 的成词判断同一口径）。
      [/每(?:天|日)|天天(?!\s*[\u4e00-\u9fa5])/, 'daily', '每天'],
      [/每个?工作日/, 'weekdays', '工作日'],
      [/每(?:周|星期)([一二三四五六日天])(?![一二三四五六日天])/, null, '每周'],
      [/每\s*(\d{1,3})\s*天/, null, '每N天'],
      [/每个?月(\d{1,2})[日号]/, null, '每月N号'],
    ];
    let hit = null;
    for (const [re, kind, label] of rules) {
      const m = re.exec(text);
      if (m) { hit = { m, kind, label }; break; }
    }
    if (hit) {
      const { m, kind, label } = hit;
      const frag = m[0];
      const at = m.index;
      if (kind === 'daily') repeat = 'daily';
      else if (kind === 'weekdays') repeat = 'weekdays';
      else if (label === '每周') {
        const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
        const d = map[m[1]];
        if (d) repeat = 'weekly:' + d;
      } else if (label === '每N天') {
        const n = Number(m[1]);
        if (n >= 1 && n <= 365) repeat = 'every:' + n + 'd';
      } else if (label === '每月N号') {
        const d = Number(m[1]);
        if (d >= 1 && d <= 31) repeat = 'monthly:' + d;
      }
      if (repeat) {
        // ⚠️ 不能无脑 slice：'每周五前交作业' 里「每周五前」的「前」是状语的一部分，
        //    直接按「每周五」的长度切会留下「前交作业」（实测）。
        //    规则：若匹配串后面紧跟「前/之前/当天」这类可接虚词，把它们一起吃掉。
        let end = at + frag.length;
        const tail = text.slice(end);
        const m2 = /^(?:之前|前|当天)/.exec(tail);
        if (m2) end += m2[0].length;
        text = text.slice(0, at) + ' ' + text.slice(end);
        hints.push(kind === 'daily' ? '每天' : (kind === 'weekdays' ? '工作日' : frag));
      }
    }
  }

  /** 删掉一个片段：只有它能独立成词时才删，否则保留（不啃坏标题）。 */
  const cut = (frag, at) => {
    if (!frag) return false;
    // ⚠️ 用正则命中位置（at），不要 indexOf：'版本!!! 交电费 !!' 里 indexOf('!!')
    //    会删掉前一个 '!' 的第一处，把标题啃坏。
    const i = (typeof at === 'number' && at >= 0) ? at : text.indexOf(frag);
    if (i < 0) return false;
    const before = i === 0 ? '' : text[i - 1];
    const after = i + frag.length >= text.length ? '' : text[i + frag.length];
    // 边界判定：中文不用空格分词，所以"前后必须是空白"太苛刻（"周五前交作业"就删不掉）。
    // 但也不能无脑删——实测「上海明天会下雨」被啃成「上海 会下雨」、
    // 「我今天生病了」被啃成「我 生病了」。
    // 折中：**片段后面紧跟中文时，除非后面是"前/之前/之内"这类可接的虚词，
    // 否则视为仍在同一个词里，不删。**
    const inWordBefore = /[A-Za-z0-9]/.test(before);
    const inWordAfter = /[A-Za-z0-9]/.test(after);
    if (inWordBefore || inWordAfter) return false;   // 嵌在英文/数字里 → 不动它
    // 后接中文且不是常见后续词 → 视为词内，保留原文
    // ⚠️ 白名单式例外不可行（实测「今天下班早」被啃、"3天后打电话"反而不解析）。
    // 改成**结构性判断**：
    //   · 日期词紧跟"前/之后/之内" → 一定是状语，允许删
    //   · 日期词位于开头、且后面是动词性短语 → 允许删
    //   · 日期词夹在中文中间，且前后能连成词（如"上海明天会下雨"） → 保留
    const afterCn = /[\u4e00-\u9fa5]/.test(after);
    if (afterCn) {
      const isPrefix = /^[前之当内]$/.test(after) || /^(前|之后|之内|以前)/.test(after);
      const atStart = before.trim() === '';
      // 开头出现 + 后接非"会/是/有/要…"这类能把前文连成词的 → 视为状语
      const verbish = /^[去回来到看写做开交考上课下班打买吃学读练记背复预收发送取办约见找聊问说讲教带帮陪接送洗刷打扫整理修换装拆搬移清]/.test(after);
      if (!isPrefix && !(atStart && verbish)) return false;
    }
    // 后接结构助词（的/地/得）→ 它是修饰语，不是元信息。删掉会啃坏标题：
    //   "明天的明天的材料" → 删成"的明天的材料"
    if (/[的地得]/.test(after)) return false;
    // 删完只剩下助词开头（"的…"）也不该发生，双保险
    const rest = text.slice(0, i) + text.slice(i + frag.length);
    if (/^\s*[的地得]/.test(rest)) return false;
    text = (text.slice(0, i) + ' ' + text.slice(i + frag.length)).replace(/\s+/g, ' ').trim();
    return true;
  };

  /** 匹配并消费一个日期片段；成功则记 due。只认第一个日期。 */
  const takeDate = (re, resolver) => {
    if (due) return;
    const m = re.exec(text);
    if (!m) return;
    const frag = m[0];
    const d = resolver(m, today);
    if (!d) return;
    if (!cut(frag, m.index)) return; // 删不干净 → 不采用（宁可留着原文）
    due = d;
    hints.push(frag.trim());
  };

  // ---- 优先级：!! 必须在 ! 之前判断，否则 !! 只吃掉一个 ! ----
  // ⚠️ 同时产出 urgent：四象限按 urgent 判「紧急」，只给 priority=2 会落进
  //    「重要·不紧急」，与界面徽章「紧急」自相矛盾。
  {
    const m2 = /(?:^|\s|(?<=[^\s!]))(!!|!)(?=\s|$)/.exec(text);
    if (m2) {
      const frag = m2[1];
      if (cut(frag, m2.index + (text[m2.index] === ' ' ? 1 : 0))) {
        priority = frag === '!!' ? 2 : 1;
        urgent = frag === '!!';
        hints.push(frag === '!!' ? '紧急' : '重要');
      }
    }
  }

  // ---- 分类：@xxx 或 #xxx（取第一个）----
  {
    const m = /(?:^|\s)[@#]([^\s@#]{1,12})(?:\s|$)/.exec(text);
    if (m) {
      const frag = m[0].trim();
      if (cut(frag)) { tag = m[1]; hints.push('@' + tag); }
    }
  }

  // ---- 日期：最具体 → 最宽泛 ----
  // 1) 2026-11-25 / 2026/11/25
  takeDate(/(?<![0-9])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?![0-9])/, (m) => {
    const mo = Number(m[2]), da = Number(m[3]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
    return m[1] + '-' + pad2(mo) + '-' + pad2(da);
  });
  // 2) 11月25日 / 11月25
  takeDate(/(?<![0-9])(\d{1,2})月(\d{1,2})[日号]?/, (m, t) => {
    const mo = Number(m[1]), da = Number(m[2]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
    // ⚠️ 必须校验真实存在：'2月29日' 在非闰年会产出 2027-02-29，
    //    交给 store 才被拒，用户看到的是「格式不对」而不是「这一年没有这天」。
    const real = (y, mo2, d2) => {
      const dt = new Date(y, mo2 - 1, d2);
      return dt.getFullYear() === y && dt.getMonth() === mo2 - 1 && dt.getDate() === d2;
    };
    const y = Number(t.slice(0, 4));
    let out = y + '-' + pad2(mo) + '-' + pad2(da);
    if (out < t) out = (y + 1) + '-' + pad2(mo) + '-' + pad2(da);  // 已过去 → 明年
    const yy = Number(out.slice(0, 4));
    return real(yy, mo, da) ? out : null;
  });

  // 3) 今天 / 明天 / 后天 / 大后天（可带 前/之前/之内）
  if (!due) {
    const rel = [['大后天', 3], ['后天', 2], ['明天', 1], ['今天', 0]];
    for (const pair of rel) {
      const word = pair[0], delta = pair[1];
      const re = new RegExp(word + '(?:前|之前|之内)?');
      if (re.test(text)) {
        const m = re.exec(text);
        if (cut(m[0].trim())) { due = addDays(today, delta); hints.push(word); }
        break;
      }
    }
  }

  // 4) N 天后 / N 天之后
  if (!due) {
    takeDate(/(\d{1,3})\s*天(?:后|之后)/, (m) => addDays(today, Number(m[1])));
  }

  // 5) 周三 / 本周三 / 下周三 / 周五前
  if (!due) {
    const m = /(下周|下星期|本周|这周|周|星期)([一二三四五六日天七1-7])(?:前|之前|当天)?/.exec(text);
    if (m) {
      const frag = m[0].trim();
      const target = WEEK_CN[m[2]];
      if (target) {
        const cur = weekdayOf(today);
        let delta;
        if (/下周|下星期/.test(m[1])) {
          delta = (7 - cur) + target;              // 下一个自然周的周X
        } else {
          delta = target - cur;
          if (delta < 0) delta += 7;               // 本周已过 → 下周同一周几
        }
        if (cut(frag)) { due = addDays(today, delta); hints.push(frag); }
      }
    }
  }

  // '2026年11月25日' 被日期正则吃掉后半段后会剩孤立的 '2026年'。
  // 但「2026年 计划写一本书」里的年份是该留的 → 只在**整条几乎只剩年份**时清理。
  if (/^\s*\d{4}年\s*$/.test(text)) text = ' ';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  // 用户只敲了元信息（如"2天后"）：标题仍然是空的。
  // **不要回退成原文**（那会让标题里继续带着日期，看起来像没解析成功）；
  // 交给调用方决定 —— 返回空 title，界面会提示"还需要写一句话"。
  const title = cleaned;
  return { title, due, priority, urgent, tag, repeat, hints };
}


  return { parse, todayLocal, addDays, weekdayOf };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = WGTodoParseImpl;
}
if (typeof window !== 'undefined') {
  window.WGTodoParse = WGTodoParseImpl;
}

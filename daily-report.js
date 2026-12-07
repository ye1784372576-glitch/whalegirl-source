'use strict';

/* ===========================================================================
   今日汇报文案生成（一键复制）
   ===========================================================================
   ⚠️ **口径不许出现第二套**：本模块**只调 `stats.js`**，自己不写任何 SQL、不自己算分钟。
      用到的：`todayLocal()`（本地 UTC+8 分日）、`minutesOf()`（actual_duration_ms 优先、
      缺失回退 duration_ms）、`buildStats(sessions, 'today')`（今天的分桶与**按任务名聚合**）。
      也就是说：统计页显示什么，这里就说什么 —— 同一个函数出的数。

   语气要求（用户）：短、口语、**可直接粘**。所以：
     · 不写"根据统计"这种机器腔；
     · 一句主句 + 一句任务明细；
     · 没数据**如实说**，绝不编。

   两个入口的安排（理由见返回值 `mode`）：
     · `'report'`  一键生成 **填好数据** 的汇报（默认、主按钮）
     · `'template'` 只要**空白模板**（次入口）
   为什么保留空白模板：有时候他只想自己写，不需要我们喂数；而且模板里那三条提示
   （学了什么/卡在哪/接下来做什么）本身就是个**思考框架**，比数据更有用。
   模板与汇报**不能合并成一个按钮**：一个给"直接粘"，一个给"自己写"，语义相反。
   =========================================================================== */

const stats = require('./stats');

/** 空白模板（原来的那份，保持原样 —— 有用户已经习惯它的形状）。 */
function defaultClipboardTemplate(reminder, timeKey) {
  const label = (reminder && reminder.label) || '提醒';
  return [
    `【${label}】${timeKey || ''}`.trim(),
    '请把目前的学习进度汇报给 DeepSeek：',
    '1) 刚才学了什么',
    '2) 卡在哪里',
    '3) 接下来做什么',
  ].join('\r\n');
}

/**
 * 今天的专注汇总（**走统计页那套口径**）。
 * @param {object[]} sessions loadFocusSessions() 的结果（phase='focus' AND completed=1）
 * @param {Date} now
 * @returns {{date:string, pomodoros:number, minutes:number, tasks:{name,minutes,pomodoros}[], hasData:boolean}}
 */
function todaySummary(sessions, now = new Date()) {
  // todayFocus 提供 date / pomodoros / minutes（同一口径）
  const focus = stats.todayFocus(sessions, now);
  // 任务维度：用 buildStats('today') 的 taskSlices（**按任务名聚合**，与统计页一致）
  const s = stats.buildStats(sessions, 'today', [], now);
  const tasks = (s.taskSlices || []).map((t) => ({
    name: t.name, minutes: t.minutes, pomodoros: t.pomodoros,
  }));
  return {
    date: focus.date,
    pomodoros: focus.pomodoros,
    minutes: focus.minutes,
    tasks,
    hasData: focus.pomodoros > 0 || focus.minutes > 0,
  };
}

/**
 * 生成"填好数据"的汇报文案。
 * @param {object[]} sessions
 * @param {object} opts {now, reminder}
 * @returns {{mode:'report'|'report-empty', text:string, summary:object}}
 */
function buildDailyReport(sessions, opts = {}) {
  const now = opts.now || new Date();
  const sum = todaySummary(sessions, now);
  const lines = [];

  if (!sum.hasData) {
    // ⚠️ **没数据不许编**：如实说，并明确今天还没开始，别伪造"0 分钟"当作成绩
    lines.push('今天还没有专注记录。');
    lines.push('今天先开一个番茄再说 —— 到点了我会再来问。');
    return { mode: 'report-empty', text: lines.join('\r\n'), summary: sum };
  }

  // 主句：短、口语、能直接粘
  const taskText = sum.tasks.length
    ? sum.tasks.map((t) => `「${t.name}」${t.minutes} 分钟`).join('、')
    : '（没绑定任务）';
  const main = sum.tasks.length === 1
    ? `今天${sum.tasks[0].name}专注了 ${sum.minutes} 分钟，${sum.pomodoros} 个番茄。`
    : `今天专注了 ${sum.minutes} 分钟，${sum.pomodoros} 个番茄。`;
  lines.push(main);

  // 任务明细：只在多于一个任务时才写（一个任务时主句已说清，别重复）
  if (sum.tasks.length > 1) lines.push(`明细：${taskText}。`);

  // 一句收尾（保持他会写的那种短句）
  lines.push('就这些。');

  return { mode: 'report', text: lines.join('\r\n'), summary: sum };
}

module.exports = { defaultClipboardTemplate, todaySummary, buildDailyReport };

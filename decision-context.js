'use strict';

/* ===========================================================================
   决策上下文装配（纯逻辑 · 不依赖 Electron / 不碰库）
   ===========================================================================
   为什么单独成模块：**线上运行和离线回放必须喂同一份上下文**，否则回放出来的
   数字和现场演示对不上。所以这里只做「把原始数据规整成决策输入」这一件事，
   数据从哪来（AW / 小督自己的库 / 回放数据集）由调用方注入。

   上下文刻意保持扁平、可读、可由人核对——评委问「它凭什么这么判断」时，
   答案是「它看到的就是这 14 个字段」。
   =========================================================================== */

const TZ = 8 * 3600 * 1000;
const p2 = (n) => String(n).padStart(2, '0');
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** epoch ms → 本地日期时间片段 */
function parts(ms) {
  const d = new Date(ms + TZ);
  return {
    dayKey: `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`,
    hm: `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`,
    weekday: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 把原始状态规整成决策输入。
 * @param {object} raw   { at:ms, afk:'not-afk'|'afk'|'unknown', fgCat, reportTodayMin,
 *                         reportYdayMin, lastReportGapMin, focusTodayMin }
 * @param {object} state { sentToday, lastResult, streakNoReportDays, slotLabel }
 */
function normalize(raw = {}, state = {}) {
  const at = typeof raw.at === 'number' ? raw.at : Date.parse(raw.at || '');
  const p = parts(at);
  const isWeekend = p.weekday === 0 || p.weekday === 6;
  const ctx = {
    at: `${p.dayKey} ${p.hm}`,
    dayKey: p.dayKey,
    time: p.hm,
    weekday: p.weekday,
    weekdayName: WEEK[p.weekday],
    minutesSinceMidnight: p.minutes,
    isWeekend,
    isLateNight: p.minutes >= 23 * 60 + 30,
    atDesk: raw.afk === 'not-afk' ? true : (raw.afk === 'afk' ? false : null),
    foreground: raw.fgCat || 'unknown',
    reportTodayMin: clamp(num(raw.reportTodayMin) || 0, 0, 24 * 60),
    reportYdayMin: clamp(num(raw.reportYdayMin) || 0, 0, 24 * 60),
    lastReportGapMin: num(raw.lastReportGapMin),
    focusTodayMin: clamp(num(raw.focusTodayMin) || 0, 0, 24 * 60),
    sentToday: clamp(num(state.sentToday) || 0, 0, 50),
    lastResult: state.lastResult || null,
    streakNoReportDays: clamp(num(state.streakNoReportDays) || 0, 0, 60),
    slotLabel: state.slotLabel || '',
  };
  return ctx;
}

/** 决策接口的输出契约（供 prompt 与校验共用，避免两处各写一套） */
const OUTPUT_CONTRACT = {
  send: 'boolean  是否现在就提醒',
  message: 'string  提醒正文，<=60 字；send=false 时给空字符串',
  next_in_minutes: 'number  下次再来问是多少分钟之后，5-180 的整数',
  reason: 'string  一句话说明为什么（<=40 字，会被记进 decision_log）',
};

/** 校验智能体返回的结构；不合格返回 {ok:false,error} */
function validateDecision(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'not_object' };
  if (typeof obj.send !== 'boolean') return { ok: false, error: 'send_not_bool' };
  if (typeof obj.message !== 'string') return { ok: false, error: 'message_not_string' };
  const msg = obj.message.trim();
  if (obj.send && !msg) return { ok: false, error: 'message_empty' };
  if (msg.length > 120) return { ok: false, error: 'message_too_long' };
  const n = Number(obj.next_in_minutes);
  if (!Number.isFinite(n) || n < 5 || n > 180) return { ok: false, error: 'next_out_of_range' };
  return {
    ok: true,
    value: {
      send: obj.send,
      message: msg.slice(0, 120),
      nextInMinutes: Math.round(n),
      reason: String(obj.reason || '').slice(0, 80),
    },
  };
}

/** 前台应用 → 粗类别（只用于上下文，不看内容） */
function appCategory(app, title) {
  const a = String(app || '').toLowerCase();
  const tt = String(title || '');
  if (/deepseek/.test(a) || /deepseek/i.test(tt)) return 'report';
  if (/^(java|steamwebhelper|bfv|bilisail|steamservice)/.test(a)) return 'entertainment';
  if (/^(weixin|qq|dingtalk)/.test(a)) return 'chat';
  if (/^(wps|winword|excel|powerpnt|acrobat|foxitreader)/.test(a)) return 'doc';
  if (/^(msedge|chrome|firefox|brave)/.test(a)) return 'browser';
  if (/^(code|windowsterminal|devenv|pycharm)/.test(a)) return 'dev';
  if (/^(lockapp)/.test(a)) return 'locked';
  if (!a) return 'unknown';
  return 'other';
}

module.exports = { normalize, validateDecision, OUTPUT_CONTRACT, parts, WEEK, appCategory };

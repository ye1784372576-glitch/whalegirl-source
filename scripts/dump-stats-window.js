'use strict';
/* 直接从真库算"近7天/今日/全部"（用 stats.js 同一口径），
   用来核对：当日期滚动时，页面上的数字**应该**是多少 —— 静态基线会随日期失效。 */
const { DatabaseSync } = require('node:sqlite');
const stats = require('../stats');

const db = new DatabaseSync('D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite', { readOnly: true });
const sessions = db.prepare(stats.FOCUS_ROWS_SQL).all();
db.close();

const now = new Date();
console.log('现在 =', now.toLocaleString('zh-CN'));
for (const p of ['today', 'week', 'month', 'year', 'all']) {
  const s = stats.buildStats(sessions, p, [], now);
  console.log(`  ${p.padEnd(6)} ${s.totalPomodoros} 番茄 / ${s.totalMinutes} 分   区间=${s.rangeLabel}`);
}
console.log('\n各会话的本地日与分钟（用于人工核对窗口）：');
const byDay = new Map();
for (const s of sessions) {
  const d = stats.localDay(s.started_at);
  byDay.set(d, (byDay.get(d) || 0) + stats.minutesOf(s));
}
for (const d of [...byDay.keys()].sort()) console.log(`  ${d}  ${byDay.get(d)} 分`);

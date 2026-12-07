'use strict';
/* 造"当前分钟到点"的提醒副本（供免打扰/调度类自检用）。
   用法：node scripts\make-due-fixture.js <输出目录> [tag...]
   为什么用文件而不是 `node -e`：PowerShell 会吃掉内联脚本里的引号（本轮反复踩）。 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ReminderStore } = require('../reminder-store');

const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const outDir = process.argv[2];
const tags = process.argv.slice(3);
if (!outDir || !tags.length) { console.error('用法: node scripts\\make-due-fixture.js <目录> <tag...>'); process.exit(2); }

const now = new Date();
const p = (n) => String(n).padStart(2, '0');
const hhmm = `${p(now.getHours())}:${p(now.getMinutes())}`;   // 当前分钟 → 立刻落在容差窗口内

fs.mkdirSync(outDir, { recursive: true });
for (const tag of tags) {
  const dest = path.join(outDir, `${tag}.sqlite`);
  fs.copyFileSync(REAL, dest);
  const d = new DatabaseSync(dest);
  const store = new ReminderStore(dest, { allowRealWrite: true, conn: d });
  d.prepare("DELETE FROM reminders WHERE label = '接管自检提醒'").run();
  store.save({ time: hhmm, label: '接管自检提醒', enabled: 1, message: '', hint: '', greeting: '' });
  const n = d.prepare('SELECT COUNT(*) c FROM reminders').get().c;
  d.close();
  console.log(`  ${tag} → 到点 ${hhmm}（当前分钟，容差 1 分内立刻 due）；reminders=${n}`);
}

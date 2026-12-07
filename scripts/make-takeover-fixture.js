'use strict';
// 给接管自检造一份副本库：插一条"约 N 秒后到点"的提醒。
// 用法：node scripts\make-takeover-fixture.js <目标库路径> [提前秒数]
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dest = process.argv[2];
const leadSec = Number(process.argv[3] || 14);
const real = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

if (!dest) { console.error('用法: node scripts\\make-takeover-fixture.js <目标库路径> [提前秒数]'); process.exit(2); }
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.copyFileSync(real, dest);

const when = new Date(Date.now() + leadSec * 1000);
const p = (n) => String(n).padStart(2, '0');
const hhmm = `${p(when.getHours())}:${p(when.getMinutes())}`;

const d = new DatabaseSync(dest);
// ⚠️ 不要手写 INSERT：`reminders` 有 NOT NULL 的 created_at/updated_at 等列，
//    手写的 SQL 会随 schema 漂移而失效（本轮就踩到 `NOT NULL constraint failed:
//    reminders.created_at`）。**写口径以 `reminder-store.js` 为单一事实源**。
const { ReminderStore } = require('../reminder-store');
const store = new ReminderStore(dest, { allowRealWrite: true, conn: d });

// 先删掉上次自检插的那条，保证可重复跑
d.prepare("DELETE FROM reminders WHERE label = '接管自检提醒'").run();
const saved = store.save({ time: hhmm, label: '接管自检提醒', enabled: 1, message: '', hint: '', greeting: '' });
const n = d.prepare('SELECT COUNT(*) c FROM reminders').get().c;
d.close();

console.log(JSON.stringify({
  dest, realDbUntouched: real, insertedAt: hhmm, leadSec,
  note: '副本库（真库只读，未改动）', reminders: n, saved,
}, null, 2));

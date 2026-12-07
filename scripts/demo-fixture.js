'use strict';

/* ===========================================================================
   演示夹具：把一份库**复制**出来，并把一条提醒的时间改成「下一分钟」
   ===========================================================================
   为什么需要：真库只读；演示又不能等真实钟点。所以复制一份、改到期时间，
   演示实例用 --db=<这份副本> 启动，生产库一个字节都不动。
   用法：node scripts\demo-fixture.js --src=<库> --out=<副本> [--at=HH:MM|now] [--quiet]
   =========================================================================== */

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const SRC = argOf('src', '');
const OUT = argOf('out', '');
const AT = argOf('at', 'now');
if (!SRC || !OUT) {
  console.error('用法: node scripts\\demo-fixture.js --src=<库> --out=<副本> [--at=HH:MM|now]');
  process.exit(2);
}
if (!fs.existsSync(SRC)) { console.error('源库不存在：' + SRC); process.exit(2); }
if (SRC.toLowerCase() === OUT.toLowerCase()) { console.error('拒绝原地改：--out 不能等于 --src（真库只读）'); process.exit(2); }

for (const f of [OUT, OUT + '-wal', OUT + '-shm']) { try { fs.unlinkSync(f); } catch { /* 不存在就算了 */ } }
fs.copyFileSync(SRC, OUT);

const db = new DatabaseSync(OUT);
const enabled = db.prepare('SELECT id, time, label FROM reminders WHERE enabled=1 ORDER BY time').all();
if (!enabled.length) { console.error('这份库里没有启用的提醒，演示无从谈起'); process.exit(3); }

const hm = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
let target = AT;
if (target === 'now') target = hm(Date.now());              // 当前分钟：起来就弹，录屏不用等
else if (target === 'next') target = hm(Date.now() + 60000); // 下一分钟：想录「时间到了才弹」用这个
const row = enabled[0];
db.prepare('UPDATE reminders SET time=? WHERE id=?').run(target, row.id);
const after = db.prepare('SELECT time, label FROM reminders WHERE enabled=1 ORDER BY time').all();
db.close();

console.log('副本：' + OUT);
console.log('把「' + (row.label || row.id) + '」从 ' + row.time + ' 改到 ' + target);
console.log('现在的启用清单：' + after.map((r) => r.time).join(' '));
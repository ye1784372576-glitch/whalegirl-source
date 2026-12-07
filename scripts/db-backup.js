'use strict';

/* ===========================================================================
   db-backup.js —— 真库每日快照（可由计划任务调用）
   ===========================================================================
   目标：把真库快照成 `D:\dsh\_backups\whalegirl-db\whalegirl-YYYYMMDD.sqlite`，保留 14 天。

   ⚠️ 为什么**不用** `Copy-Item` / 直接读文件字节：
     真库是 SQLite 且被运行中的值守实例（PID 常在变）**独占**，而且它跑在
     **WAL 模式**下 —— 数据可能还没回写到主库文件、只在 `-wal` 里。
     这种情况下：
       · `Copy-Item` 主库单文件 → 要么报「文件正由另一进程使用」，要么**拷到一份不一致
         的快照**（缺 WAL 里那部分提交）；一起拷 `-wal`/`-shm` 也要在**同一瞬间**取三份，
         靠 PowerShell 做不到原子。
       · 而且 WAL 是 **0 字节**时看似没事，一旦值守真的写了一条提醒，这个坑就现形 ——
         「现在能跑」不代表「方法对」。

   ✅ 改用 **SQLite 自己的在线备份 API**（`sqlite3_backup_*`，本机 `node:sqlite` 直接导出
      `backup(srcConn, destPath)`）。它由 SQLite 在**页级加锁**下把源库**已提交**的内容
      一致地写进目标文件，不需要停掉写入方、也不需要手工协调 WAL。这是官方给的
      「热备份」正道，等价于 `sqlite3 .backup`。
      （另一条同样正确的路是 `VACUUM INTO '<file>'`；这里选 backup API 是因为
        `node:sqlite` 已内置导出，少一层拼接。）
      代价：本机没有独立的 sqlite3.exe，所以只能用 Node —— 计划任务里用
      `node scripts\db-backup.js` 调用即可（Node 是常驻环境，不是新依赖）。

   用法：
     node scripts\db-backup.js                      # 备份 + 清理过期
     node scripts\db-backup.js --db <路径> --out <目录> --keep-days 14
     node scripts\db-backup.js --list               # 只看现有备份，不备份
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');

// ---- 参数 ----
const argv = process.argv.slice(2);
function flag(name, dflt) {
  const i = argv.indexOf('--' + name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith('--' + name + '='));
  return eq ? eq.split('=').slice(1).join('=') : dflt;
}
const REAL_DB = flag('db', 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite');
const OUT_DIR = flag('out', 'D:\\dsh\\_backups\\whalegirl-db');
const KEEP_DAYS = Number(flag('keep-days', '14')) || 14;
const LIST_ONLY = argv.includes('--list');
const EVIDENCE = path.join(__dirname, '..', '_evidence', 'db-backup.log');

const TABLES = ['reminders', 'tasks', 'timer_sessions', 'timer_runtime', 'settings', 'app_events'];
const log = [];
const say = (m) => { log.push(m); console.log(m); };

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function countsOf(db) {
  const out = {};
  for (const t of TABLES) {
    try { out[t] = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; }
    catch { out[t] = null; }
  }
  return out;
}

function listBackups() {
  if (!fs.existsSync(OUT_DIR)) return [];
  return fs.readdirSync(OUT_DIR)
    .filter((f) => /^whalegirl-\d{8}\.sqlite$/.test(f))
    .map((f) => ({ name: f, path: path.join(OUT_DIR, f), mtime: fs.statSync(path.join(OUT_DIR, f)).mtimeMs, size: fs.statSync(path.join(OUT_DIR, f)).size }))
    .sort((a, b) => a.mtime - b.mtime);
}

(async () => {
  say('=== 真库每日备份 ===');
  say(`源库   = ${REAL_DB}`);
  say(`目标   = ${OUT_DIR}`);
  say(`保留   = ${KEEP_DAYS} 天`);
  say(`方式   = SQLite 在线备份 API（sqlite3_backup，node:sqlite 的 backup()）`);
  say(`理由   = 真库被值守独占且跑在 WAL 模式；直接拷文件可能拿到不一致快照或直接报占用`);

  if (!fs.existsSync(REAL_DB)) { say(`❌ 源库不存在：${REAL_DB}`); process.exitCode = 1; return; }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (LIST_ONLY) {
    const list = listBackups();
    say(`现有备份 ${list.length} 份：`);
    for (const b of list) say(`  ${b.name}  ${(b.size / 1024).toFixed(1)} KB  ${new Date(b.mtime).toLocaleString('sv-SE')}`);
    fs.writeFileSync(EVIDENCE, log.join('\r\n') + '\r\n', 'utf8');
    return;
  }

  const dest = path.join(OUT_DIR, `whalegirl-${stamp()}.sqlite`);

  // ---- 读源库（**只读**连接；红线：真库只读）----
  let src = null;
  let srcCounts = null;
  let integrity = null;
  try {
    src = new DatabaseSync(REAL_DB, { readOnly: true });
    srcCounts = countsOf(src);
    integrity = src.prepare('PRAGMA integrity_check').get().integrity_check;
  } catch (e) {
    say(`❌ 打开源库失败：${e.message}`);
    process.exitCode = 1;
    return;
  }

  // ---- 在线备份 ----
  try {
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });   // 当天重复跑 → 覆盖
    const t0 = Date.now();
    const ret = await backup(src, dest);
    const ms = Date.now() - t0;
    say(`✅ 备份完成：${path.basename(dest)}（${(fs.statSync(dest).size / 1024).toFixed(1)} KB，耗时 ${ms} ms，backup 返回 ${ret}）`);
  } catch (e) {
    say(`❌ 备份失败：${e.message}`);
    process.exitCode = 1;
    try { src.close(); } catch { /* ignore */ }
    return;
  } finally {
    try { src.close(); } catch { /* ignore */ }
  }

  // ---- 校验：能打开 + 完整 + 六表行数与源库一致 ----
  let ok = true;
  try {
    const chk = new DatabaseSync(dest, { readOnly: true });
    const chkIntegrity = chk.prepare('PRAGMA integrity_check').get().integrity_check;
    const chkCounts = countsOf(chk);
    chk.close();

    // 打开备份会顺手生成 -shm/-wal 两个空侧文件；备份是「一份快照」，
    // 留着它们只会让目录里出现一对看似有用的空文件（实测确认过它们会生成）。
    // 关掉连接后删掉；删失败不算错。
    for (const suf of ['-shm', '-wal']) {
      try { fs.rmSync(dest + suf, { force: true }); } catch { /* ignore */ }
    }

    say('');
    say('--- 校验 ---');
    say(`源库 integrity_check = ${integrity}`);
    say(`备份 integrity_check = ${chkIntegrity}`);
    if (chkIntegrity !== 'ok') { ok = false; say('❌ 备份 integrity_check 不是 ok'); }

    say('表行数对照（源 → 备份）:');
    for (const t of TABLES) {
      const same = srcCounts[t] === chkCounts[t];
      if (!same) ok = false;
      say(`  ${t.padEnd(15)} ${String(srcCounts[t]).padStart(6)} → ${String(chkCounts[t]).padStart(6)}  ${same ? '一致' : '❌ 不一致'}`);
    }
  } catch (e) {
    ok = false;
    say(`❌ 校验失败（备份可能不可用）：${e.message}`);
  }

  // ---- 清理超过保留期的备份 ----
  say('');
  say('--- 清理 ---');
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  let deleted = 0;
  for (const b of listBackups()) {
    if (b.mtime < cutoff) { fs.rmSync(b.path, { force: true }); deleted += 1; say(`  删除过期：${b.name}`); }
  }
  const left = listBackups();
  say(`  删除 ${deleted} 份；现存 ${left.length} 份（保留 ${KEEP_DAYS} 天）`);

  say('');
  say(ok ? '✅ 全部校验通过' : '❌ 校验未通过，请检查');
  process.exitCode = ok ? 0 : 1;

  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, log.join('\r\n') + '\r\n', 'utf8');
})();

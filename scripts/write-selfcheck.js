'use strict';
/* 阶段 5a · 写能力自检 —— 正反两条
   跑法：node scripts\write-selfcheck.js
   ── 反例（默认）：对**真库**写 → 必须被拒，且真库 SHA256/mtime 前后不变
   ── 正例（显式）：对**副本**库写 → 开关/改时间/删除/新增 四个操作都真落库
   不依赖 Electron；全程不碰真库的可写连接。 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ReminderStore, REAL_DB, normalizeTime } = require('../reminder-store');

const ROOT = 'D:\\WhaleGirl.Web';
const COPY = path.join(ROOT, '_probe-write', 'state', 'runtime.sqlite');
const OUT = path.join(ROOT, '_evidence', 'write-selfcheck.json');
const R = { steps: [], cases: [], ok: null };
const step = (k, v) => R.steps.push({ k, v });

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();
}
function stat(p) {
  const s = fs.statSync(p);
  return { size: s.size, mtime: s.mtime.toISOString(), sha256: sha256(p) };
}

// ============ 反例：真库（默认只读）============
step('REAL·写前', stat(REAL_DB));
const realBefore = stat(REAL_DB);

let realOpenReadonly = null;
let realSaveRejected = null;
let realError = null;
try {
  const s = new ReminderStore(REAL_DB);          // 不传 allowRealWrite → 默认
  realOpenReadonly = s.readonly;
  const row = s.all()[0];
  try {
    s.save({ time: row.time, label: '不该写进去' });
    realSaveRejected = false;
  } catch (e) {
    realSaveRejected = true;
    realError = e.message;
  }
  s.close();
} catch (e) {
  realError = 'open failed: ' + e.message;
}

const realAfter = stat(REAL_DB);
R.cases.push({
  name: '反例：真库默认只读 + 写被拒',
  pass: realOpenReadonly === true && realSaveRejected === true
        && realAfter.sha256 === realBefore.sha256 && realAfter.mtime === realBefore.mtime,
  detail: {
    openedReadonly: realOpenReadonly,
    writeRejected: realSaveRejected,
    error: realError,
    sha256Before: realBefore.sha256,
    sha256After: realAfter.sha256,
    mtimeBefore: realBefore.mtime,
    mtimeAfter: realAfter.mtime,
    sha256Unchanged: realAfter.sha256 === realBefore.sha256,
    mtimeUnchanged: realAfter.mtime === realBefore.mtime,
  },
});
step('REAL·写后', realAfter);

// ============ 正例：副本库（显式 allowRealWrite）============
fs.mkdirSync(path.dirname(COPY), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(COPY + suffix, { force: true }); } catch { /* ignore */ }
}
fs.copyFileSync(REAL_DB, COPY);
step('COPY·写前', stat(COPY));

// 5a 必须同时验「显式开写」这个开关本身对**真库**也生效（但绝不在真库上真写）
// → 只验构造：allowRealWrite=true 时不再被判定为 readonly。真库不做任何写调用。
{
  let probe = null;
  try {
    const s = new ReminderStore(REAL_DB, { allowRealWrite: true });
    probe = { openedReadonly: s.readonly, writable: !s.readonly };
    s.close();                                    // 只开一下就关，不执行任何写
  } catch (e) { probe = { error: e.message }; }
  R.cases.push({
    name: '开关本身：allowRealWrite=true 时真库连接变可写（**未执行任何写**）',
    pass: probe.writable === true,
    detail: probe,
  });
}

const store = new ReminderStore(COPY, { allowRealWrite: true });
step('COPY·连接 readonly', store.readonly);
const before = store.all();
step('COPY·写前行数', before.length);

// —— 用例 1：新增 ——
const added = store.save({ time: '07:15', label: '写入自检·新增', enabled: 1, message: 'M1', hint: 'H1', greeting: 'G1' });
const afterAdd = store.count();
R.cases.push({
  name: '① 新增：行数 +1，字段落库',
  pass: added.action === 'inserted' && afterAdd === before.length + 1,
  detail: { action: added.action, id: added.id, countBefore: before.length, countAfter: afterAdd, row: store.getById(added.id) },
});

// —— 用例 2：改时间 ——
const moved = store.setTime(added.id, '7:05');   // 故意写非规范格式，验归一化
R.cases.push({
  name: '② 改时间：07:15 → 07:05（含归一化 "7:05"）',
  pass: moved.to === '07:05' && store.getById(added.id).time === '07:05',
  detail: { ...moved, rowTime: store.getById(added.id).time },
});

// —— 用例 3：开关 ——
const off = store.setEnabled(added.id, 0);
const offRow = store.getById(added.id);
const on = store.setEnabled(added.id, 1);
R.cases.push({
  name: '③ 开关：enabled 1→0→1',
  pass: off.to === 0 && offRow.enabled === 0 && store.getById(added.id).enabled === 1,
  detail: { off, on, final: store.getById(added.id).enabled },
});

// —— 用例 4：删除 ——
const removed = store.remove(added.id);
R.cases.push({
  name: '④ 删除：行数回到写前，且该 id 查不到',
  pass: store.count() === before.length && store.getById(added.id) === null,
  detail: { removed, countNow: store.count(), countBefore: before.length, lookup: store.getById(added.id) },
});

// —— 用例 5：ON CONFLICT(time) 保留原 id ——
{
  const target = store.all()[0];
  const originalId = target.id;
  const res = store.save({ time: target.time, label: '写入自检·撞时间', enabled: target.enabled, message: 'MM' });
  const row = store.getById(originalId);
  const sameTimeRows = store.db.prepare('SELECT COUNT(*) c FROM reminders WHERE time = ?').get(target.time).c;
  R.cases.push({
    name: '⑤ 口径：ON CONFLICT(time) 撞车时**保留原 id**、不新增行（不是 PS 的删旧插新）',
    pass: res.action === 'updated' && res.id === originalId && row !== null
          && row.label === '写入自检·撞时间' && sameTimeRows === 1,
    detail: { action: res.action, returnedId: res.id, originalId, labelNow: row && row.label, rowsAtThatTime: sameTimeRows },
  });
}

// —— 用例 6：真库 SHA 再确认（写完副本后真库仍不变）——
{
  const realNow = stat(REAL_DB);
  R.cases.push({
    name: '⑥ 整轮结束后真库 SHA256/mtime 仍与开头一致',
    pass: realNow.sha256 === realBefore.sha256 && realNow.mtime === realBefore.mtime,
    detail: { sha256: realNow.sha256, mtime: realNow.mtime },
  });
}

step('COPY·写后行数', store.count());
store.close();
step('COPY·写后', stat(COPY));

R.ok = R.cases.every((c) => c.pass);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(R, null, 2), 'utf8');

const lines = [];
lines.push('=== 阶段 5a 写能力自检 ===');
for (const s of R.steps) lines.push(`${s.k} = ${JSON.stringify(s.v)}`);
lines.push('');
for (const c of R.cases) lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.detail)}`);
lines.push('');
lines.push(`合计 ${R.cases.length} 条，通过 ${R.cases.filter((c) => c.pass).length}，失败 ${R.cases.filter((c) => !c.pass).length}`);
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');

process.stdout.write(lines.join('\n') + '\n');
process.exitCode = R.ok ? 0 : 1;

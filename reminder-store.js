'use strict';

/* ===========================================================================
   提醒写能力（阶段 5a）
   ===========================================================================
   写口径**照 WPF 线**（WhaleGirl.App\Storage\ReminderRepository.cs:48-60 的
   SaveReminder）：唯一键是 `time`，撞车时用

       INSERT ... ON CONFLICT(time) DO UPDATE SET label/enabled/message/hint/
       greeting/updated_at = excluded.*

   **不更新 id**（保留原 id）。**刻意不用** PS 老线那套「撞唯一索引就删旧行再插」
   （Storage.ps1:715-724 的 FindReminderIdByTime 回退）—— 那会把 id 换掉，
   而 Electron 侧的行绑定/后续操作用的是 id。

   安全开关（本轮红线：真库仍只读）：
     · 写连接由 `open({allowRealWrite})` 决定；默认 **false = 只读**。
     · 目标是**真库**且 allowRealWrite 不为 true → **直接抛错，连打开都不允许可写**。
       这是硬闸门，不依赖调用方自觉。
     · 所以自检只能在**副本**库上写真；真库上写必然被拒（这正是要验的反例）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

/** 归一化时间到 'HH:mm'（对齐 PS 的 Convert-ReminderTime，Storage.ps1:643-647）。 */
function normalizeTime(t) {
  const s = String(t == null ? '' : t).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]); const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

const nowIso = () => new Date().toISOString();

/** 随机 id，形状与真库既有 id 一致（'rem-' + 12 位十六进制）。 */
function newId() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 12; i += 1) s += hex[Math.floor(Math.random() * 16)];
  return `rem-${s}`;
}

class ReminderStore {
  /**
   * @param {string} dbPath
   * @param {object} opts {allowRealWrite=false, readonly=false}
   */
  constructor(dbPath, opts = {}) {
    this.dbPath = path.resolve(dbPath);
    this.isReal = this.dbPath.toLowerCase() === path.resolve(REAL_DB).toLowerCase();
    this.allowRealWrite = opts.allowRealWrite === true;

    // ---- 硬闸门：真库 + 未显式开写 → 绝不建可写连接 ----
    if (this.isReal && !this.allowRealWrite) {
      this.readonly = true;
    } else {
      this.readonly = opts.readonly === true;
    }

    if (!fs.existsSync(this.dbPath)) throw new Error('库不存在：' + this.dbPath);
    this.db = new DatabaseSync(this.dbPath, { readOnly: this.readonly });
    if (!this.readonly) {
      // 写连接上加忙等，避免与 WPF/PS 抢锁时立刻 SQLITE_BUSY
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
      try { this.db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
    }
  }

  /** 写操作前的统一检查（第二道闸门，防止有人绕过构造参数）。 */
  _assertWritable(op) {
    if (this.isReal && !this.allowRealWrite) {
      throw new Error(
        `拒绝写**真库**（${op}）：未显式开启 allowRealWrite。` +
        '本轮红线是真库只读；要在真库上写必须由用户显式切换。'
      );
    }
    if (this.readonly) throw new Error(`当前是只读连接，不能执行 ${op}`);
  }

  all() {
    return this.db.prepare('SELECT * FROM reminders ORDER BY time ASC, sort_order ASC').all();
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) c FROM reminders').get().c;
  }

  getById(id) {
    return this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) || null;
  }

  nextSortOrder() {
    return this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM reminders').get().n;
  }

  /**
   * 新增 / 保存（upsert，按 time 撞车、保留原 id）。
   * @param {object} r {id?, time, label?, enabled?, message?, hint?, greeting?}
   * @returns {{action:'inserted'|'updated', id:string, time:string}}
   */
  save(r) {
    this._assertWritable('save');
    const time = normalizeTime(r.time);
    if (!time) throw new Error('时间格式非法（需要 HH:mm）：' + r.time);
    const label = (r.label == null || String(r.label).trim() === '') ? '提醒' : String(r.label).trim();
    const enabled = r.enabled === 0 || r.enabled === false ? 0 : 1;
    const ts = nowIso();

    // 先看这个 time 是否已有行 —— 用来如实回报「新增」还是「更新」，并保留原 id
    const exist = this.db.prepare('SELECT id FROM reminders WHERE time = ?').get(time);
    const id = exist ? exist.id : (r.id || newId());
    const sortOrder = exist
      ? this.db.prepare('SELECT sort_order FROM reminders WHERE id = ?').get(id).sort_order
      : this.nextSortOrder();

    const sql = `
      INSERT INTO reminders (id, time, label, enabled, message, hint, greeting, sort_order, created_at, updated_at)
      VALUES (@id, @time, @label, @enabled, @message, @hint, @greeting, @sort_order, @created_at, @updated_at)
      ON CONFLICT(time) DO UPDATE SET
        label      = excluded.label,
        enabled    = excluded.enabled,
        message    = excluded.message,
        hint       = excluded.hint,
        greeting   = excluded.greeting,
        updated_at = excluded.updated_at`;
    this.db.prepare(sql).run({
      id,
      time,
      label,
      enabled,
      message: r.message == null ? '' : String(r.message),
      hint: r.hint == null ? '' : String(r.hint),
      greeting: r.greeting == null ? '' : String(r.greeting),
      sort_order: sortOrder,
      created_at: exist ? (this.getById(id).created_at || ts) : ts,
      updated_at: ts,
    });
    return { action: exist ? 'updated' : 'inserted', id, time, sortOrder };
  }

  /** 改时间（按 id 定位；新时间若撞上别的行，交给 ON CONFLICT 合并）。 */
  setTime(id, newTime) {
    this._assertWritable('setTime');
    const row = this.getById(id);
    if (!row) throw new Error('找不到提醒：' + id);
    const time = normalizeTime(newTime);
    if (!time) throw new Error('时间格式非法（需要 HH:mm）：' + newTime);
    this.db.prepare('UPDATE reminders SET time = ?, updated_at = ? WHERE id = ?').run(time, nowIso(), id);
    return { id, from: row.time, to: time };
  }

  /** 开关（enabled 0/1）。 */
  setEnabled(id, enabled) {
    this._assertWritable('setEnabled');
    const row = this.getById(id);
    if (!row) throw new Error('找不到提醒：' + id);
    const v = enabled ? 1 : 0;
    this.db.prepare('UPDATE reminders SET enabled = ?, updated_at = ? WHERE id = ?').run(v, nowIso(), id);
    return { id, from: row.enabled, to: v };
  }

  /** 删除（对齐 PS Remove-Reminder / WPF DeleteReminder）。 */
  remove(id) {
    this._assertWritable('remove');
    const row = this.getById(id);
    if (!row) throw new Error('找不到提醒：' + id);
    this.db.prepare('DELETE FROM reminders WHERE id = ?').run(id);
    return { id, removed: { time: row.time, label: row.label } };
  }

  close() { try { this.db.close(); } catch { /* ignore */ } }
}

module.exports = { ReminderStore, normalizeTime, newId, REAL_DB };

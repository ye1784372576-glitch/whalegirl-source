'use strict';

/* ===========================================================================
   task-store.js —— 番茄钟「任务」的创建与查询（写 `tasks` 表）
   ===========================================================================
   表结构（现有真库，**不做 schema 变更**）：
     tasks(id TEXT PK, title TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
           completed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)
   现有两行：task-574b4729865d「背单词」(completed_at 2026-09-20)
             task-65bc3840739a「背单词」(completed_at NULL)
   ⇒ `id` 沿用 `task-<12位hex>`；时间字段用 **UTC `Z` 结尾**（与库内既有值同形）。

   🔴 本模块最重要的一条：**同名策略**
   库里**本来就有两条同名「背单词」**，而**统计页是按任务名聚合的**
   （`stats.js` 的 `buildByTask` / `app.js` 的"同名去重"注释都为此）。
   所以"允许随便建同名"会**污染统计口径**：新建一个「背单词」不会产生第 3 条独立
   统计，而是把它的番茄并进已有的「背单词」那一份里 —— 用户以为在建新任务，
   实际在给老任务加分。⇒ 默认**拒绝同名**（返回 `duplicate` + 具体撞上哪几行），
   要建必须显式 `confirmDuplicate: true`（界面弹确认）。
   为什么不直接 `UNIQUE(title)`：① 现有库里已有两条同名，加约束会让 schema 迁移失败；
   ② 用户可能确实想建同名（例如"背单词(A)"这种后续要改名）；③ 我们**不该改用户的表结构**。
   为什么不做"静默合并到同名任务"：那是最糟的一种 —— 用户点了"新建"却什么都没新建，
   界面一切正常。**"没生效必须长得不像成功"**。

   输入校验一律返回**结构化原因**（`{ok:false, code, message}`），**绝不静默吞**。
   =========================================================================== */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

/** 标题长度上限（码点计数）。40 是按"中文标题 + 侧栏一行放得下"定的经验值。 */
const MAX_TITLE = 40;

const nowIso = () => new Date().toISOString();

/** 随机 id，形状与真库既有 id 一致（'task-' + 12 位十六进制）。 */
function newId() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 12; i += 1) s += hex[Math.floor(Math.random() * 16)];
  return `task-${s}`;
}

/**
 * 校验任务名。**只做校验、不碰库**，所以可以单独单测。
 * @returns {{ok:true, title:string} | {ok:false, code:string, message:string}}
 */
function validateTitle(raw) {
  if (raw === undefined || raw === null) {
    return { ok: false, code: 'empty', message: '任务名不能为空。' };
  }
  const s = String(raw);
  // 纯空格 / 空串
  if (s.trim().length === 0) {
    return { ok: false, code: 'empty', message: '任务名不能为空（或只有空格）。' };
  }
  // 换行 / 制表符：会把列表行撑破，也会让 SQLite 里出现肉眼看不出的名字
  if (/[\r\n\t]/.test(s)) {
    return { ok: false, code: 'control', message: '任务名不能包含换行或制表符。' };
  }
  // 其余控制字符（含 C0/C1、零宽字符）——**要在 trim 之前查**，
  // 否则首尾的零宽字符会被 trim 掉、用户以为存进去的和实际不一样
  if (/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/.test(s)) {
    return { ok: false, code: 'control', message: '任务名包含不可见字符（零宽/控制符），请重新输入。' };
  }
  const title = s.trim();   // 首尾空格：**去掉**（对齐现有行的样子），不是报错
  const chars = [...title].length;   // 按码点算，避免 emoji/中文被当成 2 个
  if (chars > MAX_TITLE) {
    return {
      ok: false, code: 'too_long',
      message: `任务名太长（${chars} 字），最多 ${MAX_TITLE} 字。`,
    };
  }
  return { ok: true, title };
}

class TaskStore {
  /**
   * @param {string} dbPath
   * @param {object} opts {allowRealWrite=false, readonly=false, onLog}
   */
  constructor(dbPath, opts = {}) {
    this.dbPath = path.resolve(dbPath);
    this.isReal = this.dbPath.toLowerCase() === path.resolve(REAL_DB).toLowerCase();
    this.allowRealWrite = opts.allowRealWrite === true;
    this.onLog = opts.onLog || (() => {});

    // ---- 硬闸门：真库 + 未显式开写 → 绝不建可写连接（与 reminder-store 同款）----
    this.readonly = (this.isReal && !this.allowRealWrite) || opts.readonly === true;
    if (!fs.existsSync(this.dbPath)) throw new Error('库不存在：' + this.dbPath);
    if (opts.db) {
      this.db = opts.db;
      this._ownsDb = false;
    } else {
      this.db = new DatabaseSync(this.dbPath, { readOnly: this.readonly });
      this._ownsDb = true;
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
      if (!this.readonly) {
        try { this.db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
      }
    }
  }

  /** 第二道闸门：防止有人绕过构造参数直接写 */
  _assertWritable(op) {
    if (this.isReal && !this.allowRealWrite) {
      throw new Error(`拒绝写**真库**（${op}）：未显式开启 allowRealWrite。`);
    }
    if (this.readonly) throw new Error(`当前是只读连接，不能执行 ${op}`);
  }

  /** 全部任务（列表用）。含已完成 —— 统计口径要看得见它们。 */
  all() {
    return this.db.prepare(
      'SELECT id, title, sort_order, completed_at, created_at, updated_at FROM tasks ORDER BY sort_order ASC, created_at ASC'
    ).all();
  }

  count() { return this.db.prepare('SELECT COUNT(*) c FROM tasks').get().c; }

  /** **精确同名**（trim 后逐字相等）的行。用来做同名检测与"撞上哪几行"的说明。 */
  findByTitle(title) {
    return this.db.prepare(
      'SELECT id, title, sort_order, completed_at, created_at FROM tasks WHERE title = ? ORDER BY created_at ASC'
    ).all(String(title).trim());
  }

  /** 下一个 sort_order = 当前最大值 + 1（空表从 1 开始） */
  nextSortOrder() {
    const r = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM tasks').get();
    return Number(r.m) + 1;
  }

  /**
   * 建任务。
   * @param {string} rawTitle
   * @param {object} [opts] {confirmDuplicate=false, now}
   * @returns {{ok:true, action:'inserted', id, title, sortOrder, at, duplicateOf?:string[]}
   *          |{ok:false, code, message, duplicateOf?:string[]}}
   */
  create(rawTitle, opts = {}) {
    const v = validateTitle(rawTitle);
    if (!v.ok) return v;                       // 校验失败：结构化原因，不抛、不静默
    const title = v.title;

    const same = this.findByTitle(title);
    if (same.length && opts.confirmDuplicate !== true) {
      // 默认拒绝。把"撞上了谁"一并给出，界面才能说人话。
      return {
        ok: false, code: 'duplicate',
        message: `已经有一个叫「${title}」的任务了（库里现有 ${same.length} 条同名）。`
          + '统计页是**按任务名聚合**的，建同名会把新记录的番茄并进那一条里。'
          + '要建就再确认一次、或换个名字。',
        duplicateOf: same.map((r) => r.id),
      };
    }

    // 只读（真库未开写 / 显式只读）→ **明确失败**，不假装成功
    if (this.isReal && !this.allowRealWrite) {
      return {
        ok: false, code: 'readonly',
        message: '当前是真库只读模式，不能新建任务（需要显式开启写入开关）。',
      };
    }
    if (this.readonly) {
      return { ok: false, code: 'readonly', message: '当前是只读连接，不能新建任务。' };
    }

    const at = (opts.now instanceof Date ? opts.now : new Date()).toISOString();
    const id = newId();
    const sortOrder = this.nextSortOrder();
    try {
      this.db.prepare(
        `INSERT INTO tasks (id, title, sort_order, completed_at, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?)`
      ).run(id, title, sortOrder, at, at);
    } catch (e) {
      return { ok: false, code: 'db', message: '写入失败：' + e.message };
    }
    this.onLog(`[task] 新建「${title}」id=${id} sort=${sortOrder}`
      + (same.length ? `（**同名**，用户已确认；库里原有 ${same.length} 条）` : ''));
    return {
      ok: true, action: 'inserted', id, title, sortOrder, at,
      duplicateOf: same.length ? same.map((r) => r.id) : undefined,
    };
  }

  close() { try { this.db && this.db.close(); } catch { /* 忽略 */ } }

  /* -------------------------------------------------------------------------
     选中任务：持久化到 `timer_runtime.slot='main'` 的 `state_json`
     -------------------------------------------------------------------------
     为什么存这里而不是 localStorage：用户要求「选中结果写进 timer_runtime.state_json，
     这样重启能续跑、刷新后仍保持」；而且**番茄钟的权威状态本来就在 main 进程**
     （renderer 定时器会被后台节流），选中项属于同一份状态，放一起才不会两边打架。

     ⚠️ **必须合并、不能覆盖**：`state_json` 里除了 `taskId` 还有
     `status/phase/startedAt/targetEndAt/...`（timer-engine 的整套计时状态）。
     整份覆写成 `{taskId}` 会把正在跑的计时**抹掉**。
     所以这里读出旧 JSON → 只改两个字段 → 写回。
     ------------------------------------------------------------------------- */

  /** 读回当前选中的任务（没有则 null）。 */
  selectedTask() {
    try {
      const row = this.db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
      if (!row || !row.state_json) return null;
      const st = JSON.parse(row.state_json);
      const id = st.taskId || null;
      if (!id) return null;
      const t = this.db.prepare(
        'SELECT id, title, sort_order, completed_at, created_at, updated_at FROM tasks WHERE id = ?'
      ).get(id) || null;
      // 任务已被删掉（表里没有）→ 如实说明，别静默当成"没选"
      return t ? { task: t, raw: st.taskId } : { task: null, raw: id, missing: true };
    } catch { return null; }
  }

  /**
   * 选中 / 取消选中一个任务（`taskId=null` 表示清空选择）。
   * @returns {{ok:true, taskId:string|null} | {ok:false, code, message}}
   */
  select(taskId) {
    if (this.isReal && !this.allowRealWrite) {
      return { ok: false, code: 'readonly', message: '真库只读模式：选中项无法持久化（重启后会丢）。' };
    }
    if (this.readonly) {
      return { ok: false, code: 'readonly', message: '只读连接：选中项无法持久化。' };
    }
    const id = taskId ? String(taskId) : null;
    if (id) {
      const t = this.db.prepare('SELECT id FROM tasks WHERE id = ?').get(id);
      if (!t) return { ok: false, code: 'not_found', message: `任务不存在：${id}` };
    }
    try {
      const row = this.db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
      let st = {};
      try { st = row && row.state_json ? JSON.parse(row.state_json) : {}; } catch { st = {}; }
      if (!st || typeof st !== 'object') st = {};
      st.taskId = id;                 // 合并：只动这两个字段
      st.lastFocusTaskId = id || st.lastFocusTaskId || null;
      st.updatedAt = Date.now();
      const json = JSON.stringify(st);
      // ⚠️ `timer_runtime.updated_at` 是 **NOT NULL**（实测踩过：
      //    `NOT NULL constraint failed: timer_runtime.updated_at`）——
      //    只写 slot/state_json 会整条失败。它存的是**文本**，用 ISO 字符串。
      const at = new Date().toISOString();
      this.db.prepare(
        `INSERT INTO timer_runtime (slot, state_json, updated_at) VALUES ('main', ?, ?)
         ON CONFLICT(slot) DO UPDATE SET state_json = excluded.state_json,
                                         updated_at = excluded.updated_at`
      ).run(json, at);
      return { ok: true, taskId: id };
    } catch (e) {
      return { ok: false, code: 'db', message: '写入选中项失败：' + e.message };
    }
  }
}

module.exports = { TaskStore, validateTitle, newId, MAX_TITLE, REAL_DB };

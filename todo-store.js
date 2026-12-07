'use strict';

/* ===========================================================================
   todo-store.js —— 待办清单（第 5 页「待办」的数据层）
   ===========================================================================
   为什么要建**新表**而不是复用 tasks：
     tasks 是**番茄钟任务**，语义只有「名字 + 有没有完成」
       CREATE TABLE tasks (id, title, sort_order, completed_at, created_at, updated_at)
     它的 completed_at 是"这个番茄任务做完了"，而**统计页按任务名聚合**
     （stats.js 的 buildByTask 是既定契约，两条同名「背单词」合并成一行）。
     待办需要截止日期、优先级、分类、备注，硬塞进 tasks 会把统计口径搅浑。
     ⇒ 独立建表 todos，**不动**任何既有表结构（既有 6 张表一行不改）。

   🔗 与番茄钟的**打通方式**（用户 2026-11-21 明确要"待办里能直接开计时"）：
     待办行上带一个可空的 task_id。点「开始专注」时：
       ① 待办已有 task_id 且那条 tasks 还在 → 直接用它；
       ② 否则按**同名复用**规则找 tasks 里已有的同名任务（库里本来就有两条同名
          「背单词」，复用第一条，不新建）；
       ③ 一条同名的都没有才新建一条 tasks。
     然后 taskStore.select(taskId) + 计时器 start，于是这条专注会落在
     timer_sessions.task_id 上 —— 统计页的「按任务分配」自动就能看到它，
     **统计口径一个字都不用改**。
     为什么②要"复用"而不是"新建同名"：若每点一次就新建一条同名 tasks，
     任务列表会越积越多（虽然统计按名字聚合不会算错），但用户会看到一堆重名。

   写闸门与其它 store 完全一致：**真库 + 未显式 allowRealWrite → 连可写连接都不建**，
   此时写操作返回 {ok:false, code:'readonly'}，**不抛异常**（界面据此说人话）。

   时间口径：
     · due_date 是**本地** 'YYYY-MM-DD'（"今天"按本地日历算，与统计一致）；
     · done_at / created_at / updated_at 是 **UTC ISO Z 串**（与库内既有值同形）。
   =========================================================================== */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

/** 标题上限（码点）。60 比 task 的 40 宽：待办常带一点说明。 */
const MAX_TITLE = 60;
/** 备注上限。 */
const MAX_NOTES = 500;
/** 分类名上限。 */
const MAX_TAG = 12;

const PRIORITY = { normal: 0, important: 1, urgent: 2 };
// 与界面一致：priority 只表达**重要程度**，紧急由 urgent 列单独表示
const PRIORITY_LABEL = { 0: '普通', 1: '重要', 2: '很重要' };

const pad2 = (n) => String(n).padStart(2, '0');
const nowIso = () => new Date().toISOString();
/** 待办换日时刻（凌晨 4:00 前仍视作前一天）。 */
const TODO_DAY_START_HOUR = 4;

/** 待办逻辑日 'YYYY-MM-DD'（00:00~03:59 归入前一天；不可用 UTC 截断）。 */
function todayLocal(now = new Date(), dayStartHour = TODO_DAY_START_HOUR) {
  const h = Number.isFinite(Number(dayStartHour)) ? Number(dayStartHour) : TODO_DAY_START_HOUR;
  const shift = now.getHours() < h ? 1 : 0;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - shift);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 'YYYY-MM-DD' + N 天（本地日历；跨月由 Date 处理）。 */
function addDays(dayStr, delta) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/** 两个本地日之间相差几天（b - a）。用于"逾期 N 天"「还有 N 天」。 */
function daysBetween(a, b) {
  const [y1, m1, d1] = String(a).split('-').map(Number);
  const [y2, m2, d2] = String(b).split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t2 - t1) / 86400000);
}

/** 'YYYY-MM-DD' 是否是合法日期（挡住 2026-02-30 这种）。 */
function isValidDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function newId() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 12; i += 1) s += hex[Math.floor(Math.random() * 16)];
  return `todo-${s}`;                     // 与库里 task-/sess-/evt-/rem- 的风格一致
}

/* ---------------------------------------------------------------------------
   校验（**只校验、不碰库**，所以能脱离数据库单测）
   --------------------------------------------------------------------------- */

/** 标题：空/纯空格/控制字符/超长各有各的 code，**绝不静默吞**。 */
function validateTitle(raw) {
  if (raw === undefined || raw === null) return { ok: false, code: 'empty', message: '待办内容不能为空。' };
  const s = String(raw);
  if (s.trim().length === 0) return { ok: false, code: 'empty', message: '待办内容不能为空（或只有空格）。' };
  if (/[\r\n\t]/.test(s)) return { ok: false, code: 'control', message: '待办内容不能包含换行或制表符。' };
  // 零宽/控制字符必须在 trim **之前**查，否则首尾的会被 trim 掉、存进去的和看到的不一样
  if (/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/.test(s)) {
    return { ok: false, code: 'control', message: '待办内容包含不可见字符（零宽/控制符），请重新输入。' };
  }
  const title = s.trim();
  const chars = [...title].length;
  if (chars > MAX_TITLE) return { ok: false, code: 'too_long', message: `待办太长（${chars} 字），最多 ${MAX_TITLE} 字。` };
  return { ok: true, title };
}

function validateNotes(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, notes: null };
  const s = String(raw);
  // NUL 会截断下游一切文本处理；零宽字符肉眼不可见 —— 与标题同款校验
  if (/[\u0000\u200B-\u200D\uFEFF]/.test(s)) {
    return { ok: false, code: 'notes_control', message: '备注包含不可见字符（NUL/零宽），请重新输入。' };
  }
  const chars = [...s].length;
  if (chars > MAX_NOTES) return { ok: false, code: 'notes_too_long', message: `备注太长（${chars} 字），最多 ${MAX_NOTES} 字。` };
  return { ok: true, notes: s.trim() || null };
}

function validateTag(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, tag: null };
  const s = String(raw).trim();
  if (!s) return { ok: true, tag: null };
  if (/[\r\n\t\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/.test(s)) {
    return { ok: false, code: 'tag_control', message: '分类名不能包含换行或不可见字符。' };
  }
  const chars = [...s].length;
  if (chars > MAX_TAG) return { ok: false, code: 'tag_too_long', message: `分类名太长（${chars} 字），最多 ${MAX_TAG} 字。` };
  return { ok: true, tag: s };
}

/** urgent 只接受 0/1/true/false；"false"、[]、1.5 这类一律拒。 */
function validateUrgent(raw) {
  if (raw === undefined || raw === null) return { ok: true, urgent: 0 };
  if (raw === true) return { ok: true, urgent: 1 };
  if (raw === false) return { ok: true, urgent: 0 };
  const n = Number(raw);
  if (n === 0 || n === 1) return { ok: true, urgent: n };
  return { ok: false, code: 'urgent', message: '紧急只能是 是(1) / 否(0)。' };
}

function validatePriority(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, priority: 0 };
  const n = Number(raw);
  if (![0, 1, 2].includes(n)) return { ok: false, code: 'priority', message: '优先级只能是普通(0)/重要(1)/很重要(2)。' };
  return { ok: true, priority: n };
}

/** 截止日期：空 = 无期限；否则必须是合法本地日。 */
function validateDue(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, due: null };
  const s = String(raw).trim();
  if (!s) return { ok: true, due: null };
  if (!isValidDay(s)) return { ok: false, code: 'due', message: `截止日期格式不对（要 YYYY-MM-DD，且是真实存在的日期）：${s}` };
  return { ok: true, due: s };
}

/* ---------------------------------------------------------------------------
   排序：进行中在前，逾期最靠前；同组内 优先级 > 截止日 > 手工顺序 > 创建时间
   --------------------------------------------------------------------------- */

/**
 * @param {string} today 本地日
 * @returns {(a:object,b:object)=>number}
 */
function compareTodos(today) {
  return (a, b) => {
    const da = a.done_at ? 1 : 0;
    const db2 = b.done_at ? 1 : 0;
    if (da !== db2) return da - db2;                       // 未完成在前

    if (da === 1) {                                        // 都已完成：新完成的在前
      return String(b.done_at).localeCompare(String(a.done_at));
    }
    // 逾期优先
    const oa = a.due_date && a.due_date < today ? 0 : 1;
    const ob = b.due_date && b.due_date < today ? 0 : 1;
    if (oa !== ob) return oa - ob;

    if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);

    const ua = a.due_date || '9999-12-31';
    const ub = b.due_date || '9999-12-31';
    if (ua !== ub) return ua < ub ? -1 : 1;

    if ((a.sort_order || 0) !== (b.sort_order || 0)) return (a.sort_order || 0) - (b.sort_order || 0);
    const byCreated = String(a.created_at).localeCompare(String(b.created_at));
    if (byCreated !== 0) return byCreated;
    return String(a.id).localeCompare(String(b.id));   // 兜底：保证顺序确定
  };
}

/* ---------------------------------------------------------------------------
   Store
   --------------------------------------------------------------------------- */

const CREATE_SQL = `
  CREATE TABLE IF NOT EXISTS todos (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    notes      TEXT,
    priority   INTEGER NOT NULL DEFAULT 0,
    due_date   TEXT,
    tag        TEXT,
    task_id    TEXT,
    done_at    TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`;

/** 四象限需要**两个独立轴**：重要(priority) × 紧急(urgent)。
    老表只有单轴 priority，这里用 ALTER TABLE 平滑加列（幂等）。 */
const MIGRATE_SQL = [
  "ALTER TABLE todos ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0",
  // ⚠️ 回填：老数据的 priority=2 在界面上就叫「紧急」（下拉/!!快捷词都是它），
  //    新模型里"紧急"由 urgent 列表示。不回填的话历史「紧急」条目会塌进 q2。
  "UPDATE todos SET urgent = 1 WHERE priority = 2 AND urgent = 0",
  // 重复待办（2026-11-22）：参考 Google Tasks 的做法——**不预生成**，
  // 而是勾完时按规则把 due 推到下一次，原记录留成已完成。空 = 不重复。
  "ALTER TABLE todos ADD COLUMN repeat TEXT",
  // 重复系列的来源 id（同一条规则派生出的所有实例共用一个 root），用于「一改全改」
  "ALTER TABLE todos ADD COLUMN repeat_root TEXT",
  // 记录"我是谁派生出来的"——取消勾选时靠它精确撤销，不靠 due 猜（到期日会被用户改）
  "ALTER TABLE todos ADD COLUMN repeat_parent TEXT",
  // 生成时的快照（JSON），用于判断用户是否改过这条派生实例——比"跟父条当前值比"可靠
  "ALTER TABLE todos ADD COLUMN repeat_snap TEXT",
  // 上一次完成时间（2026-11-24 起改成滚动模式：done_at 会被清空，历史靠它留痕）
  "ALTER TABLE todos ADD COLUMN last_done_at TEXT",
  // 滚动前的 due（取消勾选时还原用，2026-11-24）
  "ALTER TABLE todos ADD COLUMN prev_due TEXT",
  // 滚动后的 due（用来判断用户有没有手改过，2026-11-24）
  "ALTER TABLE todos ADD COLUMN next_due TEXT",
];

const INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_todos_done ON todos(done_at)',
  'CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date)',
  'CREATE INDEX IF NOT EXISTS idx_todos_task ON todos(task_id)',
];


/**
 * 解析重复规则（参考 Google Tasks 的语义：规则只是"下次什么时候"，
 * 不预生成实例；完成后把 due 推到下一次，并另起一条新的未完成记录）。
 *
 * 支持写法（存成字符串，便于直接改库）：
 *   ''            不重复
 *   'daily'       每天
 *   'weekdays'    每个工作日（周一~周五）
 *   'weekly:1,3'  每周一/三（1=周一 … 7=周日）
 *   'monthly:15'  每月 15 号
 *   'every:3d'    每 3 天
 */
function parseRepeat(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) return null;
  if (v === 'daily') return { kind: 'daily', label: '每天' };
  if (v === 'weekdays') return { kind: 'weekdays', label: '工作日' };
  let m = /^weekly:([1-7](?:,[1-7])*)$/.exec(v);
  if (m) {
    const days = [...new Set(m[1].split(',').map(Number))].sort((a, b) => a - b);
    const name = ['一', '二', '三', '四', '五', '六', '日'];
    return { kind: 'weekly', days, label: '每周' + days.map((d) => name[d - 1]).join('、') };
  }
  m = /^monthly:(\d{1,2})$/.exec(v);
  if (m) {
    const day = Number(m[1]);
    if (day < 1 || day > 31) return null;
    return { kind: 'monthly', day, label: '每月 ' + day + ' 号' };
  }
  m = /^every:(\d{1,3})d$/.exec(v);
  if (m) {
    const n = Number(m[1]);
    if (n < 1) return null;
    return { kind: 'every', days: n, label: '每 ' + n + ' 天' };
  }
  return null;
}

/** 'YYYY-MM-DD' → Date（本地时区正午，避开夏令时/跨时区把日期推错一天）。 */
function dayToDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateToDay(d) {
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

/**
 * 从 base（本地日期字符串，缺省=今天）往后算下一次日期。
 * ⚠️ 必须**严格大于 base**——同一天再发生一次不能又回到今天（会死循环）。
 */
function nextOccurrence(rule, baseYmd, today) {
  const r = typeof rule === 'string' ? parseRepeat(rule) : rule;
  if (!r) return null;
  const base = dayToDate(baseYmd) || dayToDate(today) || new Date();
  const d = new Date(base.getTime());
  const addDays = (n) => { d.setDate(d.getDate() + n); return d; };

  if (r.kind === 'daily') return dateToDay(addDays(1));
  if (r.kind === 'every') return dateToDay(addDays(r.days));
  if (r.kind === 'weekdays') {
    do { addDays(1); } while (d.getDay() === 0 || d.getDay() === 6);
    return dateToDay(d);
  }
  if (r.kind === 'weekly') {
    // 往后找最近的一个匹配星期（最多看 8 天，必然命中）
    for (let i = 1; i <= 8; i += 1) {
      addDays(1);
      const wd = d.getDay() === 0 ? 7 : d.getDay();   // JS 周日=0 → 转成 7
      if (r.days.includes(wd)) return dateToDay(d);
    }
    return null;
  }
  if (r.kind === 'monthly') {
    // ⚠️ 必须**从本月开始**看：原来固定 i=1（下个月）起算，
    //    于是「今天 11-05、规则每月 15 号」会被算成 12-15，跳过本月（实测 14/14 天复现）。
    //    正确语义：本月那一天还没过就用本月，过了才顺延。
    for (let i = 0; i <= 13; i += 1) {
      const y = base.getFullYear();
      const mo = base.getMonth() + i;
      const lastDay = new Date(y, mo + 1, 0).getDate();
      const cand = new Date(y, mo, Math.min(r.day, lastDay), 12, 0, 0, 0);
      if (cand > base) return dateToDay(cand);
    }
    return null;
  }
  return null;
}

const COLS = 'id, title, notes, priority, urgent, due_date, tag, task_id, done_at, sort_order, repeat, repeat_root, repeat_parent, repeat_snap, last_done_at, prev_due, next_due, created_at, updated_at';

class TodoStore {
  /**
   * @param {string} dbPath
   * @param {object} opts {allowRealWrite=false, readonly=false, onLog}
   */
  constructor(dbPath, opts = {}) {
    this.dbPath = path.resolve(dbPath);
    this.isReal = this.dbPath.toLowerCase() === path.resolve(REAL_DB).toLowerCase();
    this.allowRealWrite = opts.allowRealWrite === true;
    this.onLog = opts.onLog || (() => {});
    this.createdTable = false;

    // ---- 硬闸门：真库 + 未显式开写 → 绝不建可写连接（与 task-store 同款）----
    this.readonly = (this.isReal && !this.allowRealWrite) || opts.readonly === true;
    if (!fs.existsSync(this.dbPath)) throw new Error('库不存在：' + this.dbPath);
    if (opts.db) {
      this.db = opts.db;
      this._ownsDb = false;
    } else {
      this.db = new DatabaseSync(this.dbPath, { readOnly: this.readonly });
      this._ownsDb = true;
      // ⚠️ busy_timeout 对**只读连接同样必要**：库被别的进程 BEGIN EXCLUSIVE 时，
      //    没有它会立刻 SQLITE_BUSY，读出来是空列表（伪装成"没有数据"）。
      try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
      if (!this.readonly) {
        try { this.db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
      }
    }
    if (!this.readonly) {
      try { this.ensureTable(); } catch (e) {
        // ⚠️ 建表/迁移失败不该让整个模块瘫痪（main.js 会把 todoStore 置 null）。
        //    降级成一个只读连接，至少读得到数据。
        this.onLog('[todo] 建表/迁移失败 → 降级为只读：' + e.message);
        if (this._ownsDb) {
          try { this.db.close(); } catch { /* ignore */ }
        }
        this.db = new DatabaseSync(this.dbPath, { readOnly: true });
        this._ownsDb = true;
        try { this.db.exec('PRAGMA busy_timeout = 4000'); } catch { /* ignore */ }
        this.readonly = true;
      }
    }
  }

  /** 建表 + 索引。只在可写连接上调用。 */
  ensureTable() {
    try {
      this.db.exec(CREATE_SQL);
      // 平滑加列：列已存在会抛错，吞掉即可（幂等）
      // ⚠️ 回填必须只做一次：原来每次启动都跑 UPDATE ... WHERE priority=2 AND urgent=0，
      //    会把用户显式选的「不紧急」在重启后静默改回 1。
      //    用 PRAGMA user_version 做一次性标记。
      // ⚠️ 迁移要**逐条跑全部 ADD COLUMN**，不能只跑固定下标——
      //    原来写死 MIGRATE_SQL[0]/[1]，后来加的 repeat / repeat_root 根本没执行，
      //    表现为「table todos has no column named repeat」（2026-11-22 实测）。
      //    用 try/catch 逐条吞掉"列已存在"，幂等。
      for (let i = 0; i < MIGRATE_SQL.length; i += 1) {
        const sql = MIGRATE_SQL[i];
        if (!/^ALTER TABLE/i.test(sql)) continue;    // 回填语句单独处理
        try {
          this.db.exec(sql);
          this.onLog('[todo] 迁移：' + sql.replace(/^ALTER TABLE todos ADD COLUMN /i, '加列 '));
        } catch { /* 列已存在 */ }
      }
      // repeat_parent 回填（老库没有这一列，父子关系丢失）：
      // 同 root 内按 due 升序，前一条就是后一条的父。只回填 repeat_parent 为空的。
      try {
        // ⚠️ 必须排除系列头（id = repeat_root）：它是"第一代"，没有父。
        //    否则父条 due 被改到未来时会「根变子」，串错后再也不会被纠正。
        //    定序用 created_at（生成顺序），不用 due（会被用户改）。
        // ⚠️ 不再限定 repeat_parent IS NULL：上一版曾把"根"错写成子，
        //    只补空永远纠正不了（老用户库不会自愈）。全部非头行重算，幂等。
        const rows = this.db.prepare(
          "SELECT id, repeat_root, created_at FROM todos " +
          "WHERE repeat_root IS NOT NULL AND id <> repeat_root " +
          "ORDER BY repeat_root, created_at, rowid"
        ).all();
        const upd = this.db.prepare("UPDATE todos SET repeat_parent = ? WHERE id = ?");
        // ⚠️ 先把**系列头**的父清空：上一版可能把根错写成了某个子（"根变子"），
        //    不清就会一直指回去，取消勾选时沿错链走。
        this.db.exec("UPDATE todos SET repeat_parent = NULL WHERE repeat_root IS NOT NULL AND id = repeat_root");
        let prevRoot = null, prevId = null;
        for (const r of rows) {
          if (r.repeat_root !== prevRoot) {
            prevRoot = r.repeat_root;
            prevId = r.repeat_root;   // 系列头当第一个父
          }
          // ⚠️ 原来这里是 else if —— 每个 root 的**第一行**进了 if 分支就不写库，
          //    于是首个子条的 repeat_parent 永远是 NULL，取消父条时撤不掉（实测复发）。
          if (prevId && prevId !== r.id) upd.run(prevId, r.id);
          prevId = r.id;
        }
        if (rows.length) this.onLog('[todo] 迁移：回填 repeat_parent ' + rows.length + ' 行');
      } catch (e) { this.onLog('[todo] 回填 repeat_parent 跳过：' + e.message); }
      // 回填（有副作用的 UPDATE）必须只做一次
      const COL_VER = 1;
      const curVer = (this.db.prepare('PRAGMA user_version').get() || {}).user_version || 0;
      if (curVer < COL_VER) {
        try {
          this.db.exec('UPDATE todos SET urgent = 1 WHERE priority = 2 AND urgent = 0');
          this.db.exec('PRAGMA user_version = ' + COL_VER);
          this.onLog('[todo] 迁移：回填 urgent，user_version=' + COL_VER);
        } catch (e) { this.onLog('[todo] 回填失败：' + e.message); }
      }
      for (const s of INDEX_SQL) this.db.exec(s);
      this.createdTable = true;
      this.onLog('[todo] todos 表已就绪');
    } catch (e) {
      this.onLog('[todo] 建表失败：' + e.message);
      throw e;
    }
  }

  _readonlyResult() {
    return {
      ok: false, code: 'readonly',
      message: '当前是真库只读模式，待办改动不会落库（需要以 --allow-real-write 启动）。',
    };
  }

  /** 表在不在（只读连接上可能是老库，没有这张表）。 */
  hasTable() {
    try {
      return !!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").get();
    } catch (e) {
      // ⚠️ 读不到 ≠ 没有表。记录一条，别让上层把"锁住了"当成"空库"。
      this.onLog('[todo] 查询表结构失败：' + (e && e.message));
      return false;
    }
  }

  /** 全部待办（已按界面顺序排好）。未完成在前、逾期最靠前。 */
  all(now = new Date()) {
    if (!this.hasTable()) return [];
    try {
      const rows = this.db.prepare(`SELECT ${COLS} FROM todos`).all();
      const today = todayLocal(now);
      return rows.slice().sort(compareTodos(today));
    } catch (e) {
      // ⚠️ 老库没有 urgent 列时（只读连接无法 ALTER），不能**静默返回空数组**——
      //    那会让页面显示"还没有待办"，用户以为数据丢了。改成回退查询并明确记录。
      const msg = String(e && e.message || e);
      if (/no such column/i.test(msg)) {
        // ⚠️ 老库可能缺任意新列（urgent / repeat / repeat_root…），
        //    不能写死「只去掉 urgent」——那样读出来的行仍然没有 repeat，
        //    徽章全空、编辑下拉全「不重复」，而且日志会把原因误报成缺 urgent 列。
        //    ⇒ 按**实际存在的列**动态拼 SELECT。
        this.onLog('[todo] 库缺新列（只读模式无法迁移）→ 回退查询：' + msg);
        try {
          const have = new Set(
            this.db.prepare('PRAGMA table_info(todos)').all().map((c) => c.name)
          );
          const want = COLS.split(',').map((c) => c.trim());
          const cols = want.filter((c) => have.has(c));
          const legacy = this.db.prepare('SELECT ' + cols.join(', ') + ' FROM todos').all();
          const today = todayLocal(now);
          return legacy.map((r) => ({
            repeat: null, repeat_root: null, repeat_parent: null, repeat_snap: null,
            // 与可写迁移口径一致：老库 priority=2 就是「紧急」
            ...r,
            urgent: have.has('urgent') ? (r.urgent || 0) : (r.priority === 2 ? 1 : 0),
          })).sort(compareTodos(today));
        } catch (e2) {
          this.onLog('[todo] 回退查询也失败：' + e2.message);
          return [];
        }
      }
      this.onLog('[todo] 读取失败：' + msg);
      return [];
    }
  }

  get(id) {
    if (!this.hasTable()) return null;
    try {
      return this.db.prepare(`SELECT ${COLS} FROM todos WHERE id = ?`).get(String(id)) || null;
    } catch (e) {
      // ⚠️ 老库缺 urgent 列时不能静默返回 null —— 那会让「看得见的待办操作不了」
      //    且错误码变成 not_found（伪装成"不存在"，而不是"库结构旧"）。
      if (/no such column/i.test(String(e && e.message || e))) {
        try {
          const have = new Set(
            this.db.prepare('PRAGMA table_info(todos)').all().map((c) => c.name)
          );
          const cols = COLS.split(',').map((c) => c.trim()).filter((c) => have.has(c));
          const r = this.db.prepare('SELECT ' + cols.join(', ') + ' FROM todos WHERE id = ?').get(String(id));
          if (!r) return null;
          return {
            repeat: null, repeat_root: null, repeat_parent: null, repeat_snap: null, ...r,
            urgent: have.has('urgent') ? (r.urgent || 0) : (r.priority === 2 ? 1 : 0),
          };
        } catch { return null; }
      }
      return null;
    }
  }

  count(now = new Date()) {
    const rows = this.all(now);
    const today = todayLocal(now);
    return {
      total: rows.length,
      active: rows.filter((r) => !r.done_at).length,
      done: rows.filter((r) => !!r.done_at).length,
      today: rows.filter((r) => !r.done_at && r.due_date === today).length,
      overdue: rows.filter((r) => !r.done_at && r.due_date && r.due_date < today).length,
    };
  }

  /** 所有出现过的分类（去重、字母序）。界面用它做筛选条。 */
  tags() {
    if (!this.hasTable()) return [];
    try {
      return this.db.prepare("SELECT DISTINCT tag FROM todos WHERE tag IS NOT NULL AND tag <> '' ORDER BY tag").all().map((r) => r.tag);
    } catch { return []; }
  }

  /**
   * 四象限统计（重要 × 紧急）。
   * 艾森豪威尔矩阵的标准四格：
   *   q1 重要且紧急 → 立刻做
   *   q2 重要不紧急 → 排计划（最该投入的一格）
   *   q3 不重要但紧急 → 尽量委派/快办
   *   q4 都不 → 可以不做
   * 只统计**未完成**的；已完成的单列一个数。
   */
  quadrantCount(now = new Date()) {
    const rows = this.all(now).filter((r) => !r.done_at);
    const q = { q1: 0, q2: 0, q3: 0, q4: 0 };
    for (const r of rows) {
      const imp = (r.priority || 0) >= 1;
      const urg = !!r.urgent;
      if (imp && urg) q.q1 += 1;
      else if (imp) q.q2 += 1;
      else if (urg) q.q3 += 1;
      else q.q4 += 1;
    }
    return q;
  }

  nextSortOrder() {
    if (!this.hasTable()) return 1;
    try {
      const r = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM todos').get();
      return Number(r.m) + 1;
    } catch { return 1; }
  }

  /**
   * 新建待办。
   * @returns {{ok:true, todo:object} | {ok:false, code:string, message:string}}
   */
  create(input = {}) {
    const t = validateTitle(input.title);
    if (!t.ok) return t;
    const n = validateNotes(input.notes);
    if (!n.ok) return n;
    const g = validateTag(input.tag);
    if (!g.ok) return g;
    const p = validatePriority(input.priority);
    if (!p.ok) return p;
    const d = validateDue(input.due !== undefined ? input.due : input.due_date);
    if (!d.ok) return d;
    const ug = validateUrgent(input.urgent);
    if (!ug.ok) return ug;
    // 重复规则：'' / null → 不重复；非法写法直接拒（别静默存成坏值）
    const repeatRule = (input.repeat === undefined || input.repeat === null || String(input.repeat).trim() === '')
      ? null : String(input.repeat).trim();
    if (repeatRule && !parseRepeat(repeatRule)) {
      return { ok: false, code: 'repeat', message: '重复规则写法不对（daily / weekdays / weekly:1,3 / monthly:15 / every:3d）。' };
    }

    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();

    const at = nowIso();
    const id = newId();
    const sortOrder = this.nextSortOrder();
    try {
      this.db.prepare(
        `INSERT INTO todos (id, title, notes, priority, urgent, due_date, tag, task_id, done_at, sort_order, repeat, repeat_root, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`
      // ⚠️ 2026-11-24 roll-b 实测 #2（高）：原来 repeat_root 恒写 null，
      //    而 rollNext 靠 repeat_root 找同系列残留 → 界面新建的重复条目永远匹配不上，
      //    「两条同名同 due」清不掉（用户最常走的"加一条每天的任务"路径）。
      //    带重复规则时把 root 指向自己（一条独立系列的头）。
      ).run(id, t.title, n.notes, p.priority, ug.urgent, d.due, g.tag, sortOrder,
    repeatRule, repeatRule ? id : null, at, at);
    } catch (e) {
      return { ok: false, code: 'db', message: '写入失败：' + e.message };
    }
    const todo = this.get(id);
    this.onLog(`[todo] 新建「${t.title}」id=${id}`);
    return { ok: true, todo };
  }

  /**
   * 局部更新（只改传了的字段）。title/notes/tag/priority/due 任一给了就校验。
   * @returns {{ok:true, todo:object} | {ok:false, code:string, message:string}}
   */
  update(id, patch = {}) {
    const cur = this.get(id);
    if (!cur) return { ok: false, code: 'not_found', message: `待办不存在：${id}` };
    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();

    const sets = [];
    const vals = [];
    const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);

    if (has('title')) {
      const t = validateTitle(patch.title);
      if (!t.ok) return t;
      sets.push('title = ?'); vals.push(t.title);
    }
    if (has('notes')) {
      const n = validateNotes(patch.notes);
      if (!n.ok) return n;
      sets.push('notes = ?'); vals.push(n.notes);
    }
    if (has('tag')) {
      const g = validateTag(patch.tag);
      if (!g.ok) return g;
      sets.push('tag = ?'); vals.push(g.tag);
    }
    if (has('priority')) {
      const p = validatePriority(patch.priority);
      if (!p.ok) return p;
      sets.push('priority = ?'); vals.push(p.priority);
    }
    if (has('urgent')) {
      const ug = validateUrgent(patch.urgent);
      if (!ug.ok) return ug;
      sets.push('urgent = ?'); vals.push(ug.urgent);
    }
    if (has('repeat')) {
      const rep = (patch.repeat === null || String(patch.repeat).trim() === '') ? null : String(patch.repeat).trim();
      if (rep && !parseRepeat(rep)) {
        return { ok: false, code: 'repeat', message: '重复规则写法不对（daily / weekdays / weekly:1,3 / monthly:15 / every:3d）。' };
      }
      sets.push('repeat = ?'); vals.push(rep);
    }
    if (has('due') || has('due_date')) {
      const d = validateDue(has('due') ? patch.due : patch.due_date);
      if (!d.ok) return d;
      sets.push('due_date = ?'); vals.push(d.due);
    }
    if (sets.length === 0) return { ok: true, todo: cur, unchanged: true };

    sets.push('updated_at = ?'); vals.push(nowIso());
    vals.push(String(id));
    try {
      this.db.prepare(`UPDATE todos SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    } catch (e) {
      return { ok: false, code: 'db', message: '更新失败：' + e.message };
    }
    this.onLog(`[todo] 更新 id=${id}`);
    return { ok: true, todo: this.get(id) };
  }

  /**
   * 勾选 / 取消勾选。done=true 写 done_at，false 清空。
   * @returns {{ok:true, todo:object, done:boolean} | {ok:false, code:string, message:string}}
   */
  setDone(id, done, now = new Date()) {
    // ⚠️ 防连点（2026-11-24 roll-a 实测 #12）：滚动模式下第一次点会滚到明天，
    //    紧接着的第二次点击会因为「due 已是未来」而把**明天那条**标成已完成，
    //    次日该任务从工作视图消失。500ms 内的同一 id 重复勾选直接忽略。
    this._rollGuard = this._rollGuard || new Map();
    if (done) {
      const last = this._rollGuard.get(String(id)) || 0;
      if (now.getTime() - last < 500) {
        this.onLog('[todo] 连点忽略（500ms 内重复勾选）id=' + id);
        return { ok: true, todo: this.get(id), done: true, spawned: null, retracted: 0, throttled: true };
      }
      this._rollGuard.set(String(id), now.getTime());
    } else {
      // ⚠️ 2026-11-24 roll-d 缺陷4：取消方向必须**清掉节流记录**，
      //    否则"取消 → 500ms 内再勾"会被当成连点忽略，还弹一条"没有生成下一次"的红提示。
      this._rollGuard.delete(String(id));
    }

    const cur = this.get(id);
    if (!cur) return { ok: false, code: 'not_found', message: `待办不存在：${id}` };
    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();
    const at = now.toISOString();
    try {
      // ⚠️ 取消勾选必须同时清掉 last_done_at（2026-11-24 roll-c D2）：
      //    滚动模式下"今天做过"就靠它，不清的话取消后仍显示成已完成，
      //    用户点一次看着没反应，得点第二次。
      // ⚠️ 取消勾选：除了清 done_at / last_done_at，还要把 due **还原**到滚动前
      //    （roll-e 缺陷2：不回滚的话误勾一次再取消，今天那条就从"今天"里消失了）。
      const snap = this.get(id) || {};
      // ⚠️ 2026-11-24 roll-f 缺陷3/4：还原 due 要满足两个条件
      //   ① 用户**没手动改过** due（snap.due_date 仍等于滚动后的值）——否则会把手改值打回去；
      //   ② prev_due 有值（本来就是 null 的话，还原成 null 而不是留在滚到那天）。
      //   ⇒ 只有「当前 due == 滚动结果」且 hasPrev 时才还原；否则保留用户现在的 due。
      // ⚠️ 只有**真的滚动过**（next_due 有值）才谈还原；
      //    普通待办（没滚过）取消勾选必须原样保留 due ——
      //    上一版这里对 null 也"还原"，把普通待办的日期清成了 null（自检 C9 抓到的真 bug）。
      let restoreDue = snap.due_date;
      if (!done && snap.next_due) {
        const notEdited = snap.due_date === snap.next_due;
        if (notEdited) restoreDue = snap.prev_due || null;
      }
      this.db.prepare(
        'UPDATE todos SET done_at = ?, last_done_at = ?, due_date = ?, prev_due = ?, next_due = NULL, updated_at = ? WHERE id = ?'
      ).run(
        done ? at : null,
        done ? (snap.last_done_at || null) : null,
        done ? snap.due_date : restoreDue,
        done ? snap.prev_due : null,
        at, String(id)
      );
    } catch (e) {
      return { ok: false, code: 'db', message: '更新失败：' + e.message };
    }
    this.onLog(`[todo] ${done ? '完成' : '取消完成'} id=${id}`);

    // ── 重复待办：勾完时**原地滚动**到下一次 ────────────────────────
    // ⚠️ 2026-11-24 用户明确：「一天不应该只有一个吗？」
    //    原来的做法是「原条留成已完成 + 新起一条」，于是列表里永远有两条同名
    //    （已完成那条 + 未完成那条），用户每次都以为又是重复 bug。
    //    现在改成**同一条记录滚动**：due 推到下一次、done_at 清空、记住上次完成时间。
    //    ⇒ 一个系列永远只有 1 条，符合「每天做一次」的直觉。
    let spawned = null;
    if (done && cur.repeat) {
      try {
        spawned = this.rollNext(cur, now);
        if (spawned) {
          // 滚动成功后本条已经变成"下一次"了，不能还标着已完成
          return { ok: true, todo: spawned, done: true, spawned, retracted: 0 };
        }
      } catch (e) {
        this.onLog('[todo] 滚动到下一次失败：' + e.message);
      }
    }
    // ⚠️ 取消勾选要撤掉刚生成的那条：否则同一系列会留下两条未完成（实测）。
    //    即使 repeat 已被清空也要撤（否则先前生成的"下一次"成孤儿）。
    let retracted = 0;
    if (!done && (cur.repeat || cur.repeat_root)) {
      try { retracted = this.retractNext(cur) || 0; } catch (e) { this.onLog('[todo] 撤销下一次失败：' + e.message); }
    }
    return { ok: true, todo: this.get(id), done: !!done, spawned, retracted };
  }

  /**
   * 「这条派生实例被用户改过没有」——与 retractNext 同口径（跟**生成时快照**比，不跟父条比）。
   * @returns {boolean} 改过 → true（要保留）
   */
  /**
   * 这条派生实例「用户动过没有」——动过就必须保留（宁可留两条，也不静默丢编辑）。
   *
   * ⚠️ 2026-11-24 roll-i 查出一个致命事实：**全库没有任何 repeat_snap 写入点**
   *    （只建了列、只读、只比对；create() 和 rollNext() 都不写它）。
   *    所以「有快照」这条分支实际永远不会走 —— 之前所有"跟快照比"的修复都只修了一半。
   *
   * ⇒ 定稿判据（不依赖快照）：跟**系列头**比，只要这几项任一不同就算改过：
   *    标题 / 说明 / 分类 / 到期日 / 重复规则 / 优先级 / 紧急。
   *    顺序上先判"是否还是同一条任务"，再判"日期有没有被动过"。
   * ⚠️ 但要防误判（roll-i 缺陷3）：头自己也被改名时，子条会显得"不同"。
   *    所以**到期日必须晚于头**才算"派生实例"——派生实例的 due 天然比头晚，
   *    这一条能把「两个独立任务恰好同名」排除掉。
   */
  _isEditedByUser(k, head) {
    if (!head) return false;
    // ① 结构性差异（同名同说明同分类）→ 不同任务，不算"改过"，但也不该被当残留删
    const sameCore = (k.title || '') === (head.title || '')
      && (k.tag || '') === (head.tag || '')
      && (k.notes || '') === (head.notes || '');
    if (!sameCore) return true;   // 名字/分类/说明不一样 → 是用户改的，保留
    // ② 核心一致，再看细节有没有动过
    return (k.priority || 0) !== (head.priority || 0)
      || (k.urgent || 0) !== (head.urgent || 0)
      || (k.repeat || '') !== (head.repeat || '');
  }
  /**
   * 滚动后清理同系列的"重复残留"（2026-11-24 roll-g 缺陷1 定稿口径）。
   * 删两类：① 同系列的**未完成**行；② 与**新 due 完全相同**的已完成行（重复副本）。
   * ⚠️ 三条必须保留：
   *    ① 不同 due 的已完成历史行（上一版全删，把用户完成历史吃掉了 —— roll-f 缺陷2）；
   *    ② **用户改过**的行（改名/改期/改优先级…）—— retractNext 一直是这么做的，
   *       本函数上一版漏了这道判定，会把人手动改过的「下一次」静默删掉（roll-g 缺陷1）。
   */
  /**
   * 滚动后收掉**完全相同**的重复行（2026-11-24 roll-i 定稿，判据收窄到最保守）。
   *
   * 背景：老 spawnNext 时代勾一次会新建一条，于是库里可能出现"同名同 due 的两条未完成"。
   * 那是唯一的真 bug 产物，也该是唯一自动删除的东西。
   *
   * ⚠️ 判据（四条同时满足才删）：
   *    ① 同系列（root / parent / 自身可达）；② **未完成**（已完成的都是用户真实历史）；
   *    ③ due 与滚动后的新 due **完全相同**；④ 标题与系列头**完全相同**（改过名的一律保留）。
   *
   * ⇒ 之前几版在"用户改没改过"上反复横跳（跟快照比 / 跟头比），
   *    而 roll-i 查明 **repeat_snap 根本没有写入点**，那条路永远走不到，
   *    于是每次修复都只覆盖一半形状。收窄到"完全相同"就不需要判断"改没改过"了。
   */
  _dropStraySiblings(root, keepId, nextDue, headTitle) {
    try {
      const strays = this.db.prepare(
        "SELECT id, title FROM todos WHERE (repeat_root = ? OR repeat_parent = ? OR id = ?) " +
        "AND id <> ? AND done_at IS NULL AND due_date = ? AND title = ?"
      ).all(root, root, root, String(keepId), nextDue, String(headTitle || ''));
      for (const st of strays) {
        this.db.prepare('DELETE FROM todos WHERE id = ?').run(st.id);
        this.onLog('[todo] 收掉完全重复的残留 id=' + st.id);
      }
    } catch (e) { this.onLog('[todo] 清理残留失败：' + e.message); }
  }
  /**
   * **原地滚动**到下一次（2026-11-24 用户：「一天不应该只有一个吗？」）。
   * 与旧的 spawnNext 的区别：**不新建行**，同一条记录直接变成下一次——
   *   due_date 推到下一次、done_at 清空、updated_at 刷新、last_done_at 记下完成时间。
   * 好处：一个系列永远只有 1 条，列表里不会出现两条同名（已完成 + 未完成）。
   * 返回滚动后的这条（失败返回 null，由调用方决定要不要兜底成"完成并停"）。
   */
  rollNext(cur, now = new Date()) {
    const today = todayLocal(now);
    // ⚠️ **勾的是未来那条 → 原地不动**（2026-11-24 用户实测又看到重复）。
    //    提前把明天那条勾了，就等于明天已经做完；不该再往后滚，
    //    否则连点几次就滚到下周去了（实测连勾 10 次滚到 12-06）。
    if (cur.due_date && cur.due_date > today) {
      // ⚠️ 2026-11-24 roll-e 缺陷3：原来这里直接 return null，但 setDone 已经把 done_at 置位
      //    且无人清 → 该重复系列**永久停在已完成**，第二天起不再出现在任何工作视图，
      //    也永远不会再滚（"提前做完 → 每日任务从此消失"）。
      //    正确：勾未来那条 = 提前把那天做完了，所以**往后滚一格**（明天那条 → 后天）。
      const adv = nextOccurrence(cur.repeat, cur.due_date, today);
      if (!adv || adv <= cur.due_date) {
        this.onLog('[todo] 未来条目无法继续推进 → 保持已完成');
        return null;
      }
      let g0 = 0;
      let nx = adv;
      while (nx && nx <= cur.due_date && g0 < 400) { nx = nextOccurrence(cur.repeat, nx, today); g0 += 1; }
      if (!nx) return null;
      const at0 = now.toISOString();
      try {
        this.db.prepare(
          'UPDATE todos SET due_date = ?, done_at = NULL, updated_at = ?, last_done_at = ?, prev_due = ?, next_due = ? WHERE id = ?'
        ).run(nx, at0, at0, cur.due_date, nx, String(cur.id));
      } catch {
        this.db.prepare('UPDATE todos SET due_date = ?, done_at = NULL, updated_at = ? WHERE id = ?')
          .run(nx, at0, String(cur.id));
      }
      // ⚠️ 2026-11-24 roll-f 缺陷1：未来分支原来提前 return，**没做残留清理**，
      //    老数据「已完成父 + 未完成子（子在未来的）」勾完仍 2 行。
      this._dropStraySiblings(cur.repeat_root || cur.repeat_parent || cur.id, cur.id, nx, cur.title);
      this.onLog('[todo] 提前完成未来条目 ' + cur.due_date + ' → 滚到 ' + nx);
      return this.get(cur.id);
    }
    // 没有截止日的重复待办：以今天为基准滚到下一次（否则永远停在 null）
    const fromDue = cur.due_date || today;
    let next = nextOccurrence(cur.repeat, fromDue, today);
    if (!next) {
      this.onLog('[todo] 重复规则无效，不滚动：' + cur.repeat);
      return null;
    }
    // 下一次必须严格晚于今天（漏了很多天时不补中间那些）
    let guard = 0;
    while (next && next <= today && guard < 400) {
      next = nextOccurrence(cur.repeat, next, today);
      guard += 1;
    }
    // ⚠️ guard 用尽后必须校验：极端逾期（如 2024-01-01 的 daily）可能算出来仍是过去
    //    （roll-a 实测 #7：due 仍早于今天，页面显示"逾期 657 天"）。
    if (!next || next <= today) {
      // ⚠️ 2026-11-24 roll-b 实测 #5：极端逾期（如 due=2024-01-01 的 daily）
      //    算出来的下一次仍在过去 → 不滚动。但不能就把 done_at 留在那儿：
      //    次日那条会退化成"逾期未完成"，用户再勾一次还是滚不动，死循环。
      //    正解：至少把它推到**今天或明天**（宁可跳掉中间那些日子，也不能卡死）。
      next = nextOccurrence(cur.repeat, today, today);
      let g2 = 0;
      while (next && next <= today && g2 < 400) {
        next = nextOccurrence(cur.repeat, next, today);
        g2 += 1;
      }
      if (!next || next <= today) {
        this.onLog('[todo] 规则无法产生未来日期 → 不滚动，保持原样');
        return null;
      }
      this.onLog('[todo] 极端逾期，直接跳过中间日子滚到 ' + next);
    }

    const at = now.toISOString();
    try {
      // ⚠️ 2026-11-24 roll-e 缺陷2：记下滚动前的 due，取消勾选时还原。
      //    不回滚的话「误勾一次再取消，今天那条就从『今天』里消失了」。
      // ⚠️ 2026-11-24 roll-i：**repeat_snap 之前根本没有写入点**（只建列、只读、只比对），
      //    于是"用户改过没有"永远走兜底分支、判断全靠猜。
      //    这里在滚动时把"滚动后应有的样子"写进快照，让后续判断有据可依。
      const snapJson = JSON.stringify({
        title: cur.title, notes: cur.notes || '', priority: cur.priority || 0,
        urgent: cur.urgent || 0, tag: cur.tag || '', due_date: next, repeat: cur.repeat || '',
      });
      this.db.prepare(
        'UPDATE todos SET due_date = ?, done_at = NULL, updated_at = ?, last_done_at = ?, prev_due = ?, next_due = ?, repeat_snap = ? WHERE id = ?'
      ).run(next, at, at, cur.due_date || null, next, snapJson, String(cur.id));
    } catch (e) {
      // last_done_at 列可能还没迁移出来 → 退回不写它
      try {
        this.db.prepare('UPDATE todos SET due_date = ?, done_at = NULL, updated_at = ?, prev_due = ? WHERE id = ?')
          .run(next, at, cur.due_date || null, String(cur.id));
      } catch (e2) {
        this.onLog('[todo] 滚动写入失败：' + e2.message);
        return null;
      }
    }
    // 收掉同系列的重复残留（口径见 _dropStraySiblings）
    this._dropStraySiblings(cur.repeat_root || cur.repeat_parent || cur.id, cur.id, next, cur.title);

    this.onLog(`[todo] 重复滚动 id=${cur.id} ${cur.due_date || 'null'} → ${next}`);
    return this.get(cur.id);
  }

  /**
   * 撤销"下一次"：取消勾选时，把本条派生出去、还没完成的后续实例删掉。
   * 判据：同 repeat_root + 未完成 + due 晚于本条（或本条无 due 时晚于今天）。
   * 只删**未完成**的，已完成的保留作为历史。
   */
  retractNext(cur) {
    // ⚠️ 三条硬口径（都是实测踩出来的）：
    //  ① 判据用 repeat_parent（spawn 时记的"谁派生的"），不靠 due 猜——到期日会被改；
    //  ② 判断"用户改过没有"要跟 **生成时的快照 repeat_snap** 比，不能跟父条比——
    //     用户改的是父条时，子条留着旧标题会被误判成"子条被编辑过"，反而撤不掉；
    //  ③ 必须**递归**撤所有未完成后代：链式取消（A→B→C，取消 A 时 B 已完成、C 未完成）
    //     只撤一层会漏掉 C，系列里留两条未完成。
    let removed = 0;
    const seen = new Set();     // 防环：异常数据（互为父子）不能无限递归
    // ⚠️ 包事务：600 条链撤销实测 3968ms，逐条 autocommit 是主因（走事务预计几十 ms）。
    try { this.db.exec('BEGIN'); } catch { /* 已在事务里 */ }
    const done = () => { try { this.db.exec('COMMIT'); } catch { /* ignore */ } };
    const walk = (parentId) => {
      if (seen.has(parentId)) return;
      seen.add(parentId);
      // ⚠️ 子条要**不分完成状态**全取：链式取消时中间层（B）已完成，
      //    只取 done_at IS NULL 就下不去，孙条（C）永远撤不掉（实测）。
      const kids = this.db.prepare(
        'SELECT * FROM todos WHERE repeat_parent = ?'
      ).all(parentId);
      for (const k of kids) {
        let snap = null;
        try { snap = k.repeat_snap ? JSON.parse(k.repeat_snap) : null; } catch { snap = null; }
        // ⚠️ due 与 repeat 也算"用户动过"：用户把下一次挪到下周、或改成每周五，
        //    再取消父条时不该把他挪过的那条一起收走（宁可留两条，不静默丢编辑）。
        const edited = snap ? (
          k.title !== snap.title || (k.notes || '') !== (snap.notes || '')
          || (k.priority || 0) !== (snap.priority || 0) || (k.urgent || 0) !== (snap.urgent || 0)
          || (k.tag || '') !== (snap.tag || '')
          || (k.due_date || '') !== (snap.due_date || '') || (k.repeat || '') !== (snap.repeat || '')
        // ⚠️ 2026-11-24 roll-i 缺陷2：无快照时不能一律保留（否则取消勾选撤不掉任何派生），
        //    也不能一律删（会静默丢编辑）。折中：**跟父条比标题/分类/说明**——
        //    与父条一致 → 是机器派生的，可撤；不一致 → 用户改过，保留。
        ) : ((k.title || '') !== (cur.title || '')
          || (k.tag || '') !== (cur.tag || '')
          || (k.notes || '') !== (cur.notes || ''));
        if (edited) {
          // ⚠️ 保留自己，但**必须继续往下走**：被编辑的中间层如果跳过，
          //    它整棵子树都不会被访问，系列的孙条会残留（实测复发）。
          this.onLog(`[todo] 派生实例 ${k.id} 已被用户编辑过 → 保留不撤`);
          walk(k.id);
          continue;
        }
        if (!k.done_at) {
          this.db.prepare('DELETE FROM todos WHERE id = ?').run(k.id);
          removed += 1;
        }
        walk(k.id);   // 已完成的只当"过路点"，不删，但继续往下走
      }
    };
    try { walk(cur.id); } finally { done(); }
    if (removed) this.onLog(`[todo] 取消勾选，撤销 ${removed} 条派生实例`);
    return removed;
  }

  /**
   * 绑定番茄钟任务（打通）。只写 task_id 这一列。
   * @returns {{ok:true, todo:object} | {ok:false, code:string, message:string}}
   */
  bindTask(id, taskId) {
    const cur = this.get(id);
    if (!cur) return { ok: false, code: 'not_found', message: `待办不存在：${id}` };
    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();
    try {
      this.db.prepare('UPDATE todos SET task_id = ?, updated_at = ? WHERE id = ?')
        .run(taskId ? String(taskId) : null, nowIso(), String(id));
    } catch (e) {
      return { ok: false, code: 'db', message: '绑定失败：' + e.message };
    }
    return { ok: true, todo: this.get(id) };
  }

  /**
   * 删除。
   * @returns {{ok:true, id:string} | {ok:false, code:string, message:string}}
   */
  remove(id) {
    const cur = this.get(id);
    if (!cur) return { ok: false, code: 'not_found', message: `待办不存在：${id}` };
    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();
    try {
      // ⚠️ 删中间层会**断链**：子孙的 repeat_parent 指向一条不存在的行，
      //    之后 retractNext 沿链走不下去，取消勾选时撤不掉（实测变成孤儿）。
      //    删除前把直接子条重挂到"被删节点的父"上（没有父就挂 root）。
      const newParent = cur.repeat_parent || cur.repeat_root || null;
      this.db.prepare('UPDATE todos SET repeat_parent = ? WHERE repeat_parent = ?')
        .run(newParent, String(id));
      this.db.prepare('DELETE FROM todos WHERE id = ?').run(String(id));
    } catch (e) {
      return { ok: false, code: 'db', message: '删除失败：' + e.message };
    }
    this.onLog(`[todo] 删除 id=${id}「${cur.title}」`);
    return { ok: true, id: String(id) };
  }

  /** 清掉已完成（批量）。返回值里带删了几条 —— 界面要说得出"删了 3 条"。 */
  clearDone() {
    if (this.isReal && !this.allowRealWrite) return this._readonlyResult();
    if (this.readonly) return this._readonlyResult();
    try {
      const n = this.db.prepare('DELETE FROM todos WHERE done_at IS NOT NULL').run().changes;
      // ⚠️ 滚动模式下重复待办的 done_at 已被清空、只留 last_done_at 当"今天做过"的痕迹。
      //    清空已完成时也要把这个痕迹抹掉，否则它永远显示成完成态、又不在「已完成」列表里，
      //    用户既清不掉也搞不清（roll-a 实测 #8）。
      let cleared = 0;
      try {
        cleared = this.db
          .prepare('UPDATE todos SET last_done_at = NULL WHERE last_done_at IS NOT NULL')
          .run().changes;
      } catch { /* 老库没有该列 */ }
      this.onLog(`[todo] 清空已完成：删除 ${n} 条，清掉 ${cleared} 条完成痕迹`);
      return { ok: true, removed: Number(n) || 0, cleared: Number(cleared) || 0 };
    } catch (e) {
      return { ok: false, code: 'db', message: '清理失败：' + e.message };
    }
  }

  close() {
    if (this._ownsDb) {
      try { this.db && this.db.close(); } catch { /* 忽略 */ }
    }
  }
}

module.exports = {
  TodoStore, validateTitle, validateNotes, validateTag, validatePriority, validateDue, validateUrgent,
  parseRepeat, nextOccurrence, dateToDay,
  todayLocal, addDays, daysBetween, isValidDay, compareTodos, newId,
  TODO_DAY_START_HOUR,
  MAX_TITLE, MAX_NOTES, MAX_TAG, PRIORITY, PRIORITY_LABEL, REAL_DB,
};

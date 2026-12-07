'use strict';

/* ===========================================================================
   真库寻址（阶段 1）
   ===========================================================================
   背景：真库在 D:\dsh\WhaleGirl\state\whalegirl.sqlite。
   对本工程 D:\WhaleGirl.Web 而言，它是**兄弟目录的子目录**（dsh 是兄弟，
   WhaleGirl\state 在 dsh 里面），**不在任何一层父级链上** —— 所以老逻辑
   「从 __dirname 往上找 <祖先>\state\whalegirl.sqlite」永远命不中，
   界面就静默渲染成「还没有提醒」。见 PLAN.md §1.2。

   ---------------------------------------------------------------------------
   优先级（按顺序短路，命中即停；全部探过的路径都会回报给界面）
   ---------------------------------------------------------------------------
   P0  环境变量 WHALEGIRL_DB                     显式指定，最高优先级
   P1  <祖先>\state\whalegirl.sqlite             本层祖先链（老逻辑，保留）
   P2  <祖先>\WhaleGirl\state\whalegirl.sqlite   祖先链下的兄弟工程（老逻辑，保留）
   P3  兄弟目录推导（本轮新增，就是真库所在的那种情形）：
         <祖先>\<兄弟目录>\WhaleGirl\state\whalegirl.sqlite
         <祖先>\<兄弟目录>\state\whalegirl.sqlite
       **不写死 'dsh'** —— 把 <祖先> 下的每个子目录都当候选兄弟。
       D:\WhaleGirl.Web 的父级是 D:\，兄弟里 dsh 命中 → P3 即可找到真库。

   P3 为什么要两段式（先 WhaleGirl\state 再 state）：
     真库那层是 dsh\WhaleGirl\state，属于「兄弟目录里再套一层工程名」；
     而「兄弟目录自己就是工程根」的情形（<兄弟>\state\）也顺手覆盖。

   安全：只做「存在性 + 是不是文件」判断，**绝不创建文件**（Journal 模式下一旦
   用可写方式打开不存在的路径，SQLite 会造出一个空库）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

const DB_FILE = 'whalegirl.sqlite';
const DB_RELATIVE = ['state', DB_FILE];

/**
 * 显式指定的库路径（两条来源，**命令行 > 环境变量**）。
 * 由 `setCliDbPath()` 在启动时把 `--db=<path>` 灌进来（db-locate 不自己解析 argv，
 * 免得它被 require 进别的进程时乱读参数）。
 * @returns {{path:string, source:string}|null}
 */
let cliDbPath = null;
function setCliDbPath(p) {
  cliDbPath = (p == null || String(p).trim() === '') ? null : path.resolve(String(p));
}
function explicitDbPath() {
  if (cliDbPath) return { path: cliDbPath, source: 'P0:--db' };
  if (process.env.WHALEGIRL_DB) {
    return { path: path.resolve(process.env.WHALEGIRL_DB), source: 'P0:WHALEGIRL_DB' };
  }
  return null;
}
function hasExplicitDb() { return explicitDbPath() !== null; }

/** 祖先链最多往上走几层。 */
const MAX_ANCESTOR_DEPTH = 8;

/** 兄弟目录枚举最多回溯到第几层祖先（0 = 只在本层所在目录里找兄弟）。 */
const SIBLING_LEVELS = 2;

/** 兄弟目录枚举时跳过的重目录名（小写比较）——纯性能，不影响正确性。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '$recycle.bin', 'system volume information',
  'windows', 'windowsapps', 'wpsystem', 'program files', 'program files (x86)',
  'programdata', 'recovery', 'perflogs', 'msocache', 'appdata',
]);

/**
 * 还要跳过**自检/临时产物的目录**（前缀匹配）。
 *
 * ⚠️ 踩过的事故：自检（尤其「拿副本库做真机验证」那种）会在工程目录下留一份
 * `_probe-popup\state\whalegirl.sqlite`。它在本层（level0）就会被 P3 枚举到，
 * 于是**正式启动时安静地连上了那份测试副本**而不是真库 —— 界面上一切正常，
 * 只有提醒条数悄悄变成了副本的 11 条。这类"数据库被掉包"极难察觉。
 * 约定：本工程所有自检/临时产物一律以 `_` 开头（`_probe-*` / `_evidence` / `_stage*`），
 * 定位真库时一律跳过。
 */
const SKIP_DIR_PREFIXES = ['_', '.', '~'];

function isSkippedDir(name) {
  const n = String(name).toLowerCase();
  if (SKIP_DIRS.has(n)) return true;
  return SKIP_DIR_PREFIXES.some((p) => n.startsWith(p));
}

/** 兄弟目录枚举总量上限，防止在盘根层级把整块盘扫一遍。 */
const MAX_SIBLING_PROBES = 400;

/**
 * 按优先级生成候选路径。
 * @param {string} root 起点目录（生产 = __dirname，即工程根）
 * @returns {{path: string, source: string}[]}
 */
function databaseCandidates(root = __dirname) {
  const out = [];
  const seen = new Set();
  const push = (p, source) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return;           // 去重：P1/P2 与 P3 可能重叠
    seen.add(key);
    out.push({ path: p, source });
  };

  // ---- P0 显式指定（**两条路，命令行优先于环境变量**）----
  // 为什么要命令行：`--db` 是照着「切换命令照抄就全功能」的诉求加的。
  // 踩过的坑：有人以为 `--db` 受支持、写上了却**被静默忽略**（main.js 当时只认
  // WHALEGIRL_DB 环境变量），结果进程连上的是自动发现出来的**真库**、还带着写权限 ——
  // 「静默忽略一个参数」和「静默失败」是同一族。现在两条都认，且明确优先级。
  const explicit = explicitDbPath();
  if (explicit) push(explicit, explicit.source);

  // ---- 先算出祖先链（含本层）----
  const ancestors = [];
  let dir = path.resolve(root);
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i += 1) {
    ancestors.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;           // 到盘根了
    dir = parent;
  }

  // ---- P1 / P2 祖先链 ----
  for (const a of ancestors) {
    push(path.join(a, ...DB_RELATIVE), 'P1:ancestor-state');
    push(path.join(a, 'WhaleGirl', ...DB_RELATIVE), 'P2:ancestor-WhaleGirl');
  }

  // ---- P3 兄弟目录推导 ----
  let probes = 0;
  for (let level = 0; level < SIBLING_LEVELS && level < ancestors.length; level += 1) {
    const base = ancestors[level];
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;                          // 盘根/无权限：跳过这一层
    }
    for (const ent of entries) {
      if (probes >= MAX_SIBLING_PROBES) break;
      let isDir = false;
      try { isDir = ent.isDirectory(); } catch { isDir = false; }
      if (!isDir) continue;
      if (isSkippedDir(ent.name)) continue;      // 重目录 + 自检/临时产物目录都跳过
      const sib = path.join(base, ent.name);
      probes += 2;
      push(path.join(sib, 'WhaleGirl', ...DB_RELATIVE), `P3:sibling(level${level})-WhaleGirl`);
      push(path.join(sib, ...DB_RELATIVE), `P3:sibling(level${level})-state`);
    }
  }

  return out;
}

/** 只认「存在且是文件」——目录同名不算命中，也绝不创建。 */
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 找真库。
 *
 * P0（WHALEGIRL_DB）是**权威**的：一旦设了，就只认它这一个路径 ——
 * 指定的文件不存在就**直接报找不到**，**绝不**悄悄回落到别处。理由：
 * ① 环境变量的语义就是「我明确告诉你库在哪」，回落等于把用户的显式意图吃掉；
 * ② 回落会让「故意用 WHALEGIRL_DB 指向坏路径」这种反向验证**测不出来**（看起来一切正常）。
 *
 * @returns {{path: string|null, source: string|null, pinnedByEnv: boolean,
 *            candidates: {path:string,source:string}[]}}
 */
function findDatabase(root = __dirname) {
  const pinned = hasExplicitDb();
  if (pinned) {
    const e = explicitDbPath();
    const candidate = { path: e.path, source: e.source };
    if (isFile(e.path)) {
      return { path: e.path, source: e.source, pinnedByEnv: true, candidates: [candidate] };
    }
    // 权威但找不到：只回报这一个候选，让界面把「就是这个路径不对」讲清楚
    return { path: null, source: null, pinnedByEnv: true, candidates: [candidate] };
  }

  const candidates = databaseCandidates(root);
  for (const c of candidates) {
    if (isFile(c.path)) {
      return { path: c.path, source: c.source, pinnedByEnv: false, candidates };
    }
  }
  return { path: null, source: null, pinnedByEnv: false, candidates };
}

module.exports = { DB_FILE, databaseCandidates, findDatabase, setCliDbPath, explicitDbPath, hasExplicitDb };

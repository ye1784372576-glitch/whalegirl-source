'use strict';

/* ===========================================================================
   app-manifest.js —— 推导「哪些文件属于应用」+ 校验闭包完整性
   ===========================================================================
   为什么单独成模块（而不是留在 build-app.js 里）：
     ① 构建脚本要能被**回归测试**（故意造一个"少了模块"的目录，断言它报错）；
     ② 本次事故（2026-10-11）的根因就是"清单是**硬编码白名单**、没人校验它是否完整" ——
        要防它复发，就得让这套推导**可被独立测试**，而不是只能"跑一次真构建看看"。

   ⚠️ 事故回顾（用户上线才发现，发布版直接崩）：
     新增 `daily-report.js` / `checkin.js` / `quiet.js` 三个被 main.js require 的模块，
     白名单没跟着改 → 一个都没进发布目录 → `Cannot find module './daily-report'`。
     而构建脚本**照样打了 ✅ 自检**（那条只查"有没有 node_modules/自检产物"，
     **查不出少了模块**）——危险就在于**它长得像成功**。

   现在的机制（三条互补，缺一不可）：
     ① **推导**：require 图（文本级扫描，**懒加载的 require 也算**）+ HTML `<script>/<link>`
        + CSS `url()` + 显式 INCLUDE_DIRS（assets 这种"运行期才按路径取"的资源）。
     ② **校验**：每个相对 require 都必须解析到闭包内的文件；解析不到就**报错中止**，
        绝不"跳过"。HTML/CSS 引用的本地资源同样必须存在。
     ③ **实机启动**（在 build-app.js 里）：真的起一次发布版，断言心跳出现
        `hidden start` / `reminder loop start`。静态推导挡不住运行时问题（语法错、
        动态拼路径、运行期才 require），这条兜底。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

/** JS 入口（Electron 读 package.json 的 main；preload 由 main 指定）。 */
const ENTRY_JS = ['main.js', 'preload.js'];
/** 页面入口。 */
const ENTRY_HTML = ['index.html', 'popup.html'];
/** 闭包之外**额外**要带上的运行时必需文件（不是被 require 的，但运行时按路径打开）。 */
const EXTRA_RUNTIME = [
  'package.json',
  'scripts/wg-singleinstance.ps1',
  'scripts/wg-window-watch.exe',
  'scripts/db-backup.js',
];

/**
 * ⚠️ **只能手工维护**的一类：整目录带上。
 *    `assets\` 是典型 —— 鲸鱼娘立绘由渲染层在**运行期拼路径**加载，HTML/CSS 里不出现字面量，
 *    静态扫描**推导不出来**。这是"推导"的**已知盲区**，所以必须显式列出、
 *    并在输出里单独报出来（不能像以前那样藏在一个笼统白名单里）。
 */
const INCLUDE_DIRS = [
  'assets',
  // themes\ 是 --theme=<name> 按文件名读的（main.js 里 path.join(__dirname,'themes',...）），
  // 静态扫描扫不到字面量，所以必须显式列进来。
  // ⚠️ 2026-11-21 踩过：加了 themes/light.css 但没进清单 → 发布版 insertCSS 找不到文件，
  //    心跳只留一行「找不到文件」，界面**照旧是深色**，看起来像"主题没做"。
  'themes',
];

/**
 * ⚠️ **已写好但还没接线**的模块：require 图里找不到（没人 require），但属于应用、且带自检，
 *    要跟着发布 —— 否则下一轮"接线"时发布版又崩。
 *    这跟本次事故是**同族风险的反向情形**：以前是"白名单漏了新模块"，
 *    现在是"闭包会误删还没接线的模块"。两边都要显式兜住。
 *    ⇒ 某个模块接上线之后，就可以从这里删掉（闭包会自动接手）。
 */
const KEEP_UNUSED = [
  'reminder-store.js',   // UI 写入口就绪但还没接（PLAN 待办③）
  'timer-store.js',      // 番茄钟引擎已由 focus-timer.js 接线；这个旧落库封装仍未接
];

/** 明确排除（自检产物与文档）。**显式列出**，不靠"不在白名单里"隐形跳过。 */
const EXCLUDE_DIRS = new Set([
  'node_modules', 'app', '_evidence', 'shots', 'themes', '.dsh-meow',
  '_probe-app', '_probe-hidden', '_probe-ipc', '_probe-lifecycle', '_probe-phase1',
  '_probe-popup', '_probe-release', '_probe-takeover', '_probe-write', '_probe-checkin',
  '_probe-quiet', '_probe-logrot', '_probe-logrot-live', '_gui_check', '.git',
]);
const EXCLUDE_FILE_PATTERNS = [
  /^_/, /selfcheck\.js$/, /^PLAN\.md$/, /\.log$/, /\.health$/, /\.bak$/, /\.xml$/,
  /^make-.*fixture\.js$/, /^dump-.*\.js$/, /^bc-regression\.js$/, /^png-.*\.js$/,
];
const isExcluded = (rel) => {
  const parts = rel.split(/[\\/]/);
  if (parts.some((p) => EXCLUDE_DIRS.has(p))) return true;
  const base = parts[parts.length - 1];
  return EXCLUDE_FILE_PATTERNS.some((re) => re.test(rel) || re.test(base));
};

function relFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...relFiles(p, base));
    else out.push(path.relative(base, p));
  }
  return out;
}

/** 文本级扫描所有**相对** require（含懒加载 —— 我们不执行它，所以不会漏）。 */
function scanRequires(absFile) {
  const out = [];
  let src;
  try { src = fs.readFileSync(absFile, 'utf8'); } catch { return out; }
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) if (m[1].startsWith('.')) out.push(m[1]);
  return out;
}

/** 相对 require → 真实文件（补 .js/.json/index.js）。 */
function resolveLocal(root, fromAbs, spec) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  for (const t of [base, base + '.js', base + '.json', path.join(base, 'index.js')]) {
    try { if (fs.statSync(t).isFile()) return path.relative(root, t).replace(/\\/g, '/'); } catch { /* next */ }
  }
  return null;
}

function scanHtmlRefs(root, absFile) {
  const out = [];
  let src;
  try { src = fs.readFileSync(absFile, 'utf8'); } catch { return out; }
  for (const re of [/<script[^>]+src=["']([^"']+)["']/g, /<link[^>]+href=["']([^"']+)["']/g]) {
    let m;
    while ((m = re.exec(src))) {
      const v = m[1];
      if (/^(https?:|data:|\/\/)/.test(v)) continue;
      const abs = path.resolve(path.dirname(absFile), v.split('?')[0]);
      try { if (fs.statSync(abs).isFile()) out.push(path.relative(root, abs).replace(/\\/g, '/')); } catch { /* skip */ }
    }
  }
  return out;
}

function scanCssRefs(root, absFile) {
  const out = [];
  let src;
  try { src = fs.readFileSync(absFile, 'utf8'); } catch { return out; }
  const re = /url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const v = m[1];
    if (/^(https?:|data:)/.test(v)) continue;
    const abs = path.resolve(path.dirname(absFile), v.split('?')[0]);
    try { if (fs.statSync(abs).isFile()) out.push(path.relative(root, abs).replace(/\\/g, '/')); } catch { /* skip */ }
  }
  return out;
}

/**
 * 推导应用文件闭包。
 * @param {string} root 工程根（可注入，便于测试）
 * @returns {{files:string[], missing:{from:string,spec:string}[], why:Object}}
 */
function deriveAppFiles(root) {
  const files = new Set();
  const why = {};
  const missing = [];
  const add = (rel, reason) => {
    const n = rel.replace(/\\/g, '/');
    if (!files.has(n)) { files.add(n); why[n] = reason; }
  };

  for (const rel of EXTRA_RUNTIME) {
    if (fs.existsSync(path.join(root, rel))) add(rel, '运行时按路径打开');
    else missing.push({ from: '(EXTRA_RUNTIME)', spec: rel });
  }

  const queue = [];
  for (const e of ENTRY_JS) { add(e, 'JS 入口'); queue.push(e); }

  const drainJs = () => {
    while (queue.length) {
      const rel = queue.shift();
      const abs = path.join(root, rel);
      for (const spec of scanRequires(abs)) {
        const target = resolveLocal(root, abs, spec);
        if (!target) { missing.push({ from: rel, spec }); continue; }
        if (isExcluded(target)) { missing.push({ from: rel, spec: `${spec} → ${target}（命中排除规则）` }); continue; }
        if (!files.has(target)) { add(target, `被 ${rel} require`); queue.push(target); }
      }
    }
  };
  drainJs();

  const htmlQueue = [];
  for (const e of ENTRY_HTML) {
    if (fs.existsSync(path.join(root, e))) { add(e, 'HTML 入口'); htmlQueue.push(e); }
    else missing.push({ from: '(ENTRY_HTML)', spec: e });
  }
  const seenHtml = new Set();
  while (htmlQueue.length) {
    const rel = htmlQueue.shift();
    if (seenHtml.has(rel)) continue;
    seenHtml.add(rel);
    for (const ref of scanHtmlRefs(root, path.join(root, rel))) {
      if (isExcluded(ref)) continue;
      if (!files.has(ref)) {
        add(ref, `被 ${rel} 引用`);
        if (ref.endsWith('.js')) queue.push(ref);
        if (ref.endsWith('.html')) htmlQueue.push(ref);
      }
    }
  }
  drainJs();   // HTML 引入的 JS 也可能 require

  for (const rel of [...files]) {
    if (!rel.endsWith('.css')) continue;
    for (const ref of scanCssRefs(root, path.join(root, rel))) if (!isExcluded(ref)) add(ref, `被 ${rel} 引用`);
  }

  for (const d of INCLUDE_DIRS) {
    const abs = path.join(root, d);
    if (!fs.existsSync(abs)) { missing.push({ from: '(INCLUDE_DIRS)', spec: d }); continue; }
    for (const rel of relFiles(abs)) add(`${d}/${rel.replace(/\\/g, '/')}`, `整目录纳入（${d}，运行期资源）`);
  }

  for (const rel of KEEP_UNUSED) {
    if (fs.existsSync(path.join(root, rel))) add(rel, '已写好但还没接线（KEEP_UNUSED）');
    else missing.push({ from: '(KEEP_UNUSED)', spec: rel });
  }

  return { files: [...files].sort(), missing, why };
}

/**
 * 【校验】闭包完整性：每个相对 require 都必须解析到闭包里的真实文件。
 * 这条是"新模块再也不会被漏掉"的**证明**：只要有人 require 它，它就必须在闭包里。
 * @returns {{ok:boolean, problems:string[], checkedRequires:number}}
 */
function verifyClosure(root, files) {
  const set = new Set(files.map((f) => f.toLowerCase()));
  const problems = [];
  let checked = 0;
  for (const rel of files) {
    if (!rel.endsWith('.js')) continue;
    const abs = path.join(root, rel);
    for (const spec of scanRequires(abs)) {
      checked += 1;
      const target = resolveLocal(root, abs, spec);
      if (!target) { problems.push(`${rel} → require('${spec}') 解析不到文件`); continue; }
      if (!set.has(target.toLowerCase())) problems.push(`${rel} → require('${spec}') = ${target} **不在发布闭包里**`);
    }
  }
  // HTML / CSS 引用的本地资源也必须在
  for (const rel of files) {
    if (!rel.endsWith('.html') && !rel.endsWith('.css')) continue;
    const refs = rel.endsWith('.html')
      ? scanHtmlRefs(root, path.join(root, rel))
      : scanCssRefs(root, path.join(root, rel));
    for (const ref of refs) {
      checked += 1;
      if (!set.has(ref.toLowerCase())) problems.push(`${rel} → 引用 ${ref} **不在发布闭包里**`);
    }
  }
  return { ok: problems.length === 0, problems, checkedRequires: checked };
}

module.exports = {
  deriveAppFiles, verifyClosure, isExcluded, relFiles,
  ENTRY_JS, ENTRY_HTML, EXTRA_RUNTIME, INCLUDE_DIRS, KEEP_UNUSED, EXCLUDE_DIRS,
};

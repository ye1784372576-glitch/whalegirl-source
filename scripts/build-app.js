'use strict';

/* ===========================================================================
   build-app.js —— 组装「稳定发布目录」（不依赖 node_modules）
   ===========================================================================
   为什么必须做（埋着的雷）：线上计划任务原先指向
     `D:\WhaleGirl.Web\node_modules\electron\dist\electron.exe`
   而 **node_modules 是包管理器管的地盘** —— 哪天 `npm install/ci`、切分支、
   或者清一次缓存，值守就断了，而且断得**没有声音**（同型教训：WPF 那次
   「不能让计划任务跑 bin\Debug」）。

   产出结构（全都在 `D:\WhaleGirl.Web\app\` 下）：
     app\electron\           ← electron 运行时整套（exe + dll + locales + resources + pak + icudtl…）
     app\src\                ← 应用源码（main.js/preload.js/index.html/popup.html/纯逻辑模块/renderer/assets/scripts）
     app\src\package.json    ← **必须有**：Electron 把 app 目录当包解析，读它的 `main` 字段
     app\README-发布说明.txt  ← 指向与回退办法（给人看的）

   刻意**不用** electron-builder / electron-packager：网络不可达、也不需要。

   用法：
     node scripts\build-app.js            # 增量重建（先清 src，electron 已存在则跳过）
     node scripts\build-app.js --force    # 连 electron 运行时一起重新复制
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

const PROJECT = path.join(__dirname, '..');
const APP = path.join(PROJECT, 'app');
const APP_ELECTRON = path.join(APP, 'electron');
const APP_SRC = path.join(APP, 'src');
const SRC_DIST = path.join(PROJECT, 'node_modules', 'electron', 'dist');

const FORCE = process.argv.includes('--force');
/** 只推导+比对，**不写任何东西**（连 app\ 都不碰）。用来核对"会拷什么/会删什么"。 */
const DRY_RUN = process.argv.includes('--dry-run');
/** 只跑"能起来吗"自检，针对指定目录（用于验证自检本身真的抓得住崩溃）。 */
const BOOT_ONLY = (process.argv.find((a) => a.startsWith('--boot-check-only=')) || '').split('=')[1];

/* ===========================================================================
   发布清单：**自动推导，不再硬编码白名单**（推导+校验逻辑见 `scripts/app-manifest.js`）
   ===========================================================================
   ⚠️ 事故（2026-10-11，用户上线才发现）：
     这里原先是**硬编码白名单**。新增了 daily-report.js / checkin.js / quiet.js
     三个被 main.js require 的应用模块，**白名单没跟着改** → 它们一个都没进发布目录，
     而发布版的 main.js 已经 require 它们 → **发布版直接崩**
     （Cannot find module './daily-report'）。
     更糟的是构建脚本**照样打了 ✅ 自检** —— 那条只查"没有 node_modules、没有 _evidence
     或 _probe 开头的目录、没有 shots"，**查不出"少了模块"**。危险点在于**它长得像成功**。

   ⇒ 三条互补机制（细节与理由都在 app-manifest.js 头部）：
     ① 推导：require 图（含懒加载）+ HTML/CSS 引用 + 显式 INCLUDE_DIRS；
     ② 校验：每个相对 require 必须落在闭包里，否则**报错中止**（不再"跳过"）；
     ③ 实机启动：真的起一次发布版，断言心跳出现 hidden start / reminder loop start。
   =========================================================================== */

const {
  deriveAppFiles, verifyClosure, relFiles,
} = require('./app-manifest');

const log = [];
const say = (m) => { log.push(m); console.log(m); };

// 说明：旧版这里有两个"直接往 app\src 拷"的辅助函数（copyFile / copyDir），
// 已被"先构建到暂存目录、再 syncStaged 逐文件覆盖"取代（见下方 ②）。
// 保留这段注释是为了让后来的人知道**为什么**不再直接拷 —— 直接拷会在
// "先清空目录"那一步踩 EPERM（应用正跑在 app\src 里）。

function walk(dir) {
  let files = 0; let bytes = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = walk(p); files += r.files; bytes += r.bytes; }
    else { files += 1; bytes += fs.statSync(p).size; }
  }
  return { files, bytes };
}

/** 把文件列表按所在目录分组（输出用：让人一眼看出"拷了哪些"）。 */
function byDirOf(list) {
  const byDir = {};
  for (const rel of list) {
    const d = path.dirname(rel).replace(/\\/g, '/');
    const key = d === '.' ? '(根)' : d + '/';
    (byDir[key] = byDir[key] || []).push(path.basename(rel));
  }
  return byDir;
}

/**
 * 把 `staging` 的内容同步进 `target`：**逐文件覆盖 + 只删多余文件 + 自底向上删空目录**。
 * 绝不 `rmSync` 目录本身 —— 目标可能正是运行中进程的 cwd / 锁定文件所在地。
 *
 * 返回 { wrote, same, staleFiles, staleDirs, failed }
 */
function syncStaged(staging, target, opts = {}) {
  const label = opts.label || '内容';
  fs.mkdirSync(target, { recursive: true });
  const wanted = new Set(relFiles(staging).map((r) => r.toLowerCase()));
  let wrote = 0; let same = 0;
  const failed = []; const staleFiles = []; const staleDirs = [];

  for (const rel of relFiles(staging)) {
    const from = path.join(staging, rel);
    const to = path.join(target, rel);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const a = fs.readFileSync(from);
      // 内容相同就不碰：运行的 exe / dll 内容没变时**一个字节都不会去写**
      if (fs.existsSync(to)) {
        const b = fs.readFileSync(to);
        if (a.length === b.length && a.equals(b)) { same += 1; continue; }
      }
      fs.writeFileSync(to, a);
      wrote += 1;
    } catch (e) {
      failed.push({ rel, code: e.code, message: e.message });
    }
  }

  (function clean(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(target, p);
      if (e.isDirectory()) { clean(p); continue; }
      if (!wanted.has(rel.toLowerCase())) {
        try { fs.unlinkSync(p); staleFiles.push(rel); }
        catch (err) { failed.push({ rel, code: err.code, message: `残留清理失败：${err.message}` }); }
      }
    }
  })(target);

  (function prune(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      prune(p);
      try {
        if (fs.readdirSync(p).length === 0) { fs.rmdirSync(p); staleDirs.push(path.relative(target, p)); }
      } catch { /* 非空或占用，跳过 */ }
    }
  })(target);

  return { wrote, same, staleFiles, staleDirs, failed, label };
}

// ---------------------------------------------------------------------------
/* `--boot-check-only=<目录>`：只跑"能起来吗"这一条，针对给定目录。
   存在意义：**证明这条自检真的抓得住崩溃**（拿一个故意缺模块的目录喂给它应当报 FAIL）。
   没有这个口子的话，自检本身永远没被验证过 —— "自检自己静默失败"是我们反复栽的坑。 */
if (BOOT_ONLY) {
  const dir = path.resolve(PROJECT, BOOT_ONLY);
  console.log(`=== boot-check-only: ${dir} ===`);
  const b = bootCheck(dir);
  if (b.why) { console.log(`❌ 无法执行：${b.why}`); process.exit(1); }
  for (const [k, v] of Object.entries(b.checks)) console.log(`  ${v ? '✓' : '✗'} ${k}`);
  console.log(`  退出码 = ${b.status}`);
  if (b.stderr) console.log(`  stderr: ${b.stderr}`);
  const keys = b.lines.filter((l) => l.trim());
  if (keys.length) { console.log('  心跳：'); for (const l of keys) console.log('   ' + l.trim()); }
  console.log(b.ok ? '✅ 能起来' : '❌ 起不来（自检正确报错）');
  process.exit(b.ok ? 0 : 1);
}

say('=== 组装稳定发布目录 ===');
say(`工程根   = ${PROJECT}`);
say(`发布目录 = ${APP}`);

// ① electron 运行时
//
// ⚠️ 老写法是 `rmSync(APP_ELECTRON, {recursive:true})` 再整拷 —— 同一个坑：
//    应用正跑在 `app\electron\electron.exe` 上时，**exe 是锁定文件**，
//    删目录/覆盖 exe 都会失败或把正在跑的东西弄坏。
//    所以这里也走"暂存 + 逐文件覆盖 + 只删多余文件"同一条路（`syncStaged`），
//    并且**内容相同的文件一律跳过**（运行的 exe 内容没变就不会被碰）。
if (!fs.existsSync(SRC_DIST)) throw new Error('找不到 node_modules\\electron\\dist —— .npmrc 的镜像别删，先 npm install electron');
if (FORCE || !fs.existsSync(path.join(APP_ELECTRON, 'electron.exe'))) {
  say('· 刷新 electron 运行时（暂存 + 逐文件覆盖，不删目录）…');
  const { wrote, same, failed } = syncStaged(SRC_DIST, APP_ELECTRON, { label: '运行时' });
  const ver = fs.readFileSync(path.join(APP_ELECTRON, 'version'), 'utf8').trim();
  say(`  完成：覆盖 ${wrote} / 跳过 ${same}；运行时声明版本 = ${ver}`);
  if (failed.length) for (const f of failed) say(`  ⚠️ ${f.rel} [${f.code || '?'}] ${f.message}`);
} else {
  say('· electron 运行时已存在（要强制重刷加 --force）');
}

// ② 应用源码：**先构建到暂存目录，再逐文件覆盖** —— 不许删 `app\src` 目录本身。
//
// ⚠️ 为什么不能像以前那样"先 rmSync 清空 app\src"：
//    线上值守进程的 **cwd 就是 `app\src`**（`electron.exe "D:\WhaleGirl.Web\app\src" --hidden …`），
//    被占用时 `fs.rmSync(APP_SRC, {recursive:true})` 直接抛
//    `EPERM syscall=rm … Permission denied` —— Windows 不允许删除一个活进程的工作目录。
//    （实测复现：PID 29092 正在跑 app\src 时，rmSync 必失败。）
//    改成：**只删文件、不删目录**。
say('· 推导发布清单（require 图 + HTML/CSS 引用，**不是硬编码白名单**）…');
const derived = deriveAppFiles(PROJECT);
const APP_FILES = derived.files;
const missingRequires = derived.missing;
say(`  闭包 = ${APP_FILES.length} 个文件`);
// 【校验 1】**完整性**：每个相对 require / HTML/CSS 引用都必须落在闭包里。
// 这是本次事故的直接防线 —— 以前"不在白名单里"会被**静默跳过**，现在必须报错。
const closure = verifyClosure(PROJECT, APP_FILES);
if (missingRequires.length || !closure.ok) {
  say('');
  say('❌ 发布闭包**不完整**（构建中止，绝不半成品上线）：');
  for (const m of missingRequires) say(`   无法解析：${m.from}  →  require('${m.spec}')`);
  for (const p of closure.problems) say(`   ${p}`);
  say('   （常见原因：新模块被 EXCLUDE 规则误伤、require 路径写错、或 HTML/CSS 引了不存在的文件）');
  process.exitCode = 1;
  throw new Error(`发布闭包不完整：${missingRequires.length + closure.problems.length} 个问题`);
}
say(`  ✓ 完整性校验：${closure.checkedRequires} 个引用（require + HTML/CSS）全部落在闭包内`);

// 【校验 2】入口与关键模块必须在
const MUST_HAVE = ['package.json', 'main.js', 'preload.js', 'index.html'];
const lack = MUST_HAVE.filter((f) => !APP_FILES.includes(f));
if (lack.length) throw new Error(`发布闭包缺少必需文件：${lack.join(', ')}`);
for (const rel of APP_FILES) {
  if (!fs.existsSync(path.join(PROJECT, rel))) throw new Error(`发布清单里的文件不存在：${rel}`);
}

// ---- dry-run：只报"会拷什么 / 会删什么"，不写任何东西 ----
if (DRY_RUN) {
  const existing = fs.existsSync(APP_SRC)
    ? relFiles(APP_SRC).map((r) => r.replace(/\\/g, '/'))
    : [];
  const wantSet = new Set(APP_FILES.map((f) => f.toLowerCase()));
  const existSet = new Set(existing.map((f) => f.toLowerCase()));
  const willWrite = [];
  const willSkip = [];
  for (const rel of APP_FILES) {
    const to = path.join(APP_SRC, rel);
    let same = false;
    try {
      const a = fs.readFileSync(path.join(PROJECT, rel));
      if (fs.existsSync(to)) { const b = fs.readFileSync(to); same = a.length === b.length && a.equals(b); }
    } catch { /* 读不到就当要写 */ }
    (same ? willSkip : willWrite).push(rel);
  }
  const willDelete = existing.filter((f) => !wantSet.has(f.toLowerCase()));
  const missing = APP_FILES.filter((f) => !existSet.has(f.toLowerCase()));

  say('');
  say('  ── DRY RUN（未写入任何文件）──');
  for (const key of Object.keys(byDirOf(APP_FILES)).sort()) {
    const list = byDirOf(APP_FILES)[key];
    say(`   ${key.padEnd(12)} ${list.length} 个：${list.sort().join(' ')}`);
  }
  say(`  将写入 ${willWrite.length} 个${willWrite.length ? '：' + willWrite.join(' ') : ''}`);
  say(`  内容一致跳过 ${willSkip.length} 个`);
  say(`  发布目录缺这些（就是"以前会漏掉"的信号）：${missing.length ? missing.join(' ') : '无'}`);
  say(`  将删除残留 ${willDelete.length} 个${willDelete.length ? '：' + willDelete.join(' ') : ''}`);
  say(`  完整性校验：${missingRequires.length ? '✗ ' + missingRequires.length + ' 个引用无法解析' : '✓ 通过'}`);
  say('  （dry-run 结束，未做自检B 实机启动；真正构建请去掉 --dry-run）');
  fs.mkdirSync(path.join(PROJECT, '_evidence'), { recursive: true });
  fs.writeFileSync(path.join(PROJECT, '_evidence', 'build-app.log'), log.join('\r\n') + '\r\n', 'utf8');
  process.exit(process.exitCode || 0);
}

say('· 构建 src 到暂存目录 …');
const STAGE = path.join(APP, `.stage-${process.pid}`);fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
for (const rel of APP_FILES) {
  const to = path.join(STAGE, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(PROJECT, rel), to);
}
say(`  暂存完成：${walk(STAGE).files} 个文件`);

// ---- 同步：逐文件覆盖（**不删目录**）----
say('· 逐文件覆盖到 app\\src（应用运行时也安全）…');
const synced = syncStaged(STAGE, APP_SRC, { label: 'src' });
fs.rmSync(STAGE, { recursive: true, force: true });

// ③ 输出要**一眼看懂**：分组列出实际拷了什么、删了什么（以前只有"覆盖7/跳过24"，看不出缺模块）
say('');
say(`  ── 本次写入 ${synced.wrote} 个 / 内容一致跳过 ${synced.same} 个 ──`);
const byDir = {};
for (const rel of APP_FILES) {
  const d = path.dirname(rel).replace(/\\/g, '/');
  const key = d === '.' ? '(根)' : d + '/';
  (byDir[key] = byDir[key] || []).push(path.basename(rel));
}
for (const key of Object.keys(byDir).sort()) {
  say(`   ${key.padEnd(12)} ${byDir[key].length} 个：${byDir[key].sort().join(' ')}`);
}
if (synced.staleFiles.length) {
  say(`  ── 清理残留（已不属于应用，共 ${synced.staleFiles.length} 个）──`);
  for (const f of synced.staleFiles) say(`   ✗ 删除 ${f}`);
} else {
  say('  ── 清理残留：无（发布目录里已没有多余文件）──');
}
if (synced.staleDirs.length) say(`  清空空目录 ${synced.staleDirs.length} 个：${synced.staleDirs.join(', ')}`);
if (synced.failed.length) {
  say('');
  say('❌ 有文件没能同步（应用在跑时极少数文件可能被占用）：');
  for (const f of synced.failed) say(`   ${f.rel}  [${f.code || '?'}] ${f.message}`);
  process.exitCode = 1;
}

// ③ 发布说明
const readme = [
  '小督 Electron 版 · 稳定发布目录',
  '',
  '这个目录**不依赖工程目录里的 node_modules**，可以整目录搬走。',
  '',
  '启动（值守/隐藏常驻）：',
  '  app\\electron\\electron.exe "app\\src" --hidden --allow-real-write \\',
  '      --db "D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite" \\',
  '      --heartbeat "<某个日志路径>"',
  '',
  '启动（打开界面）：把 --hidden 去掉即可。',
  '',
  '回退到 node_modules 那版：把计划任务的可执行文件改回',
  '  D:\\WhaleGirl.Web\\node_modules\\electron\\dist\\electron.exe',
  '参数不变（仍然是 --hidden --allow-real-write --db … --heartbeat …）。',
  '',
  '重新生成这个目录：node scripts\\build-app.js          （应用运行中也安全）',
  '要连 electron 运行时一起刷：node scripts\\build-app.js --force',
  '',
  '【应用运行中也能安全重建】',
  '线上值守进程的 cwd 就是这个 app\\src 目录，Windows 不允许删活进程的工作目录，',
  '所以构建脚本**不删目录**：它先构建到暂存目录，再逐文件覆盖（内容相同的跳过、',
  '运行时 exe 不会被写），最后只删"已不在发布清单里"的多余文件。',
  '',
].join('\r\n');
fs.writeFileSync(path.join(APP, 'README-发布说明.txt'), readme, 'utf8');

// ④ 汇总
const els = walk(APP_ELECTRON);
const src = walk(APP_SRC);
say('');
say(`electron 运行时：${els.files} 个文件 / ${(els.bytes / 1048576).toFixed(1)} MB`);
say(`src（应用）  ：${src.files} 个文件 / ${(src.bytes / 1024).toFixed(1)} KB`);
say(`可执行文件   ：${path.join(APP_ELECTRON, 'electron.exe')}`);
say(`app 目录     ：${path.join(APP_SRC)}`);

// ⑤ 自检 A：发布目录里**不许**出现 node_modules / 自检产物
const banned = [];
(function scan(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '_evidence', 'shots', '.dsh-meow'].includes(e.name) || e.name.startsWith('_probe')) {
        banned.push(p);
      } else scan(p);
    }
  }
})(APP_SRC);
if (banned.length) {
  say('');
  say('❌ 发布目录里出现了不该有的东西：');
  for (const b of banned) say('   ' + b);
  process.exitCode = 1;
} else {
  say('  ✓ 自检A（内容）：发布目录内无 node_modules、无 _evidence/_probe*/shots');
}

/* ---------------------------------------------------------------------------
   ⑥ 自检 B（**最关键**）：**真的启动一次发布版**，断言它活着
   ---------------------------------------------------------------------------
   ⚠️ 为什么必须有这一条：本次事故里构建脚本打了 `✅ 自检` 却上线即崩 ——
      旧自检只查"有没有不该有的东西"，**查不出"少了模块"**。
      静态 require 图能挡住"漏拷模块"，但**挡不住**运行时才炸的问题
      （语法错、动态拼接的路径、运行期才 require 的模块）。所以这里真的起一次。
   同时这条也顺手验证了 electron 运行时是完整可用的（exe 能跑、能读 app\src）。
   --------------------------------------------------------------------------- */
function bootCheck(appSrcDir = APP_SRC) {
  const { spawnSync } = require('node:child_process');
  const exe = path.join(APP_ELECTRON, 'electron.exe');
  if (!fs.existsSync(exe)) return { ok: false, why: '找不到发布版 electron.exe' };

  // 副本库（红线：绝不拿真库跑自检）
  const fixtureDir = path.join(PROJECT, '_probe-release');
  fs.mkdirSync(fixtureDir, { recursive: true });
  const db = path.join(fixtureDir, 'bootcheck.sqlite');
  const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
  if (fs.existsSync(REAL)) fs.copyFileSync(REAL, db);
  else return { ok: false, why: '真库不在，无法造副本（不敢用真库跑）' };

  const hb = path.join(fixtureDir, 'bootcheck-heartbeat.log');
  fs.rmSync(hb, { force: true });

  // ⚠️ **必须给自检实例一个独立的临时 user-data-dir**。
  //    踩过（用户 01:32 的 stderr 原文）：
  //      `Unable to move the cache: 拒绝访问 (0x5)` / `Unable to create cache`
  //      / `Gpu Cache Creation failed: -2`
  //    —— 线上值守实例占着**默认** userData，构建自检的临时实例进不去。
  //    注意：`main.js` 早就支持 `--user-data-dir=`（那正是为这个坑加的），**是我这里没传**。
  //    ⇒ 造在 `_probe-release` 下、跑完清掉，**别把 Chromium 缓存垃圾留在工程里**。
  const udd = path.join(fixtureDir, 'bootcheck-userdata');
  try { fs.rmSync(udd, { recursive: true, force: true }); } catch { /* 忽略 */ }
  fs.mkdirSync(udd, { recursive: true });

  // 环境清洗：本机 shell 注入了 ELECTRON_RUN_AS_NODE，会把它顶成普通 Node → 必崩
  const env = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_FORCE_IS_PACKAGED']) delete env[k];

  const args = [
    appSrcDir,
    '--hidden', '--no-popup',
    `--db=${db}`,
    '--tick-seconds=1', '--exit-after=6',
    '--lock-suffix=buildcheck',            // 独立命名空间，绝不干扰线上/其它自检
    `--user-data-dir=${udd}`,              // 独立用户目录，绝不和值守实例抢缓存
    `--heartbeat=${hb}`,
    // 构建自检不要往用户托盘里插图标（闪一下也是打扰）
    '--no-tray',
    '--tab=reminders',
  ];
  const r = spawnSync(exe, args, { cwd: APP, env, timeout: 60000, windowsHide: true, encoding: 'utf8' });
  const text = fs.existsSync(hb) ? fs.readFileSync(hb, 'utf8') : '';
  const all = text + '\n' + String(r.stdout || '') + '\n' + String(r.stderr || '');
  const lines = text.split(/\r?\n/);
  const checks = {
    heartbeatWritten: text.length > 0,
    hiddenStart: /hidden start/.test(text),
    reminderLoop: /reminder loop start/.test(text),
    // ⚠️ 这里原来只查 "Cannot find module" 和 "Uncaught Exception"，
    //    而 Electron 在主进程**加载期**崩掉时走的是 "App threw an error during load"
    //    —— 复现缺模块时 `noUncaught` 竟然**通过了**（假绿）。三个都查。
    noCannotFindModule: !/Cannot find module/i.test(all),
    noUncaught: !/Uncaught Exception/i.test(all),
    noAppLoadError: !/App threw an error during load/i.test(all)
      && !/Unable to load app/i.test(all) && !/Error launching app/i.test(all),
    // 退出码必须**明确是 0**；null（被信号杀/超时）也算失败
    exitClean: r.status === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  // 收尾：**自检产物不留垃圾**（Chromium 用户目录会长出一堆 Cache/Trust Tokens/index）
  try { fs.rmSync(udd, { recursive: true, force: true }); } catch { /* 忽略 */ }
  return { ok, checks, hb, db, exe, args, status: r.status, stderr: String(r.stderr || '').slice(0, 600), lines: lines.slice(0, 24) };
}

say('');
say('· 自检B（能起来吗）：真的启动一次发布版 …');
const boot = bootCheck();
if (boot.why) {
  say(`  ❌ 自检B 无法执行：${boot.why}`);
  process.exitCode = 1;
} else {
  for (const [k, v] of Object.entries(boot.checks)) {
    say(`   ${v ? '✓' : '✗'} ${k}`);
  }
  if (!boot.ok) {
    say('');
    say('  ❌ 发布版**起不来** —— 构建失败，不要上线。');
    say(`     退出码 = ${boot.status}`);
    if (boot.stderr) say(`     stderr: ${boot.stderr}`);
    say('     心跳前几行：');
    for (const l of boot.lines) if (l.trim()) say('       ' + l);
    process.exitCode = 1;
  } else {
    const keys = boot.lines.filter((l) => /hidden start|reminder loop start/.test(l));
    say('   ✓ 发布版能起来。关键心跳：');
    for (const l of keys) say('       ' + l.trim());
  }
}

// ⑦ 汇总
say('');
if (process.exitCode === 0 || process.exitCode === undefined) {
  say('✅ 构建成功：闭包完整 + 发布版实机启动通过');
  say(`   src（应用） ${src.files} 个文件 / ${(src.bytes / 1024).toFixed(1)} KB`);
  say(`   本次：写入 ${synced.wrote} / 跳过 ${synced.same} / 删除残留 ${synced.staleFiles.length}`);
} else {
  say('❌ 构建失败（见上方 ✗ 项）—— **不要把这样的发布目录拿去上线**');
}
// 明确回答"以后再加新模块会不会又漏": 说明机制怎么兜
say('');
say('提示：新增应用模块**不需要**再改本脚本 —— 清单由 require 图 + HTML/CSS 引用自动推导，');
say('      任何被 main.js/preload.js（含懒加载）或页面引用到的文件都会自动纳入；');
say('      漏拷会先被"完整性校验"拦住，运行期问题由"自检B 实机启动"兜底。');

fs.mkdirSync(path.join(PROJECT, '_evidence'), { recursive: true });
fs.writeFileSync(path.join(PROJECT, '_evidence', 'build-app.log'), log.join('\r\n') + '\r\n', 'utf8');

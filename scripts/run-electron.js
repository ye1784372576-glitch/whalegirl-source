'use strict';

/* ===========================================================================
   run-electron.js —— 唯一允许用来在本机拉起 Electron 的入口
   ===========================================================================
   为什么必须有这一层（钉子 0）：
     本机的 ELECTRON_RUN_AS_NODE=1 被注入在**每一次 shell 的 Process 环境**里
     （User / Machine 作用域都是空的，所以用户双击图标不受影响，但从 pwsh 拉起的
     每一次 electron.exe 都会中招）。一旦中招：
       · process.type            = undefined   （真 Electron 主进程应为 'browser'）
       · require('electron')     = 'string'    （只是 exe 路径，不是 API 对象）
       · app / BrowserWindow / ipcMain 全是 undefined
       · main.js 会崩在 ipcMain.handle(...) 那一行
     而 stdout 又会被 GUI 子系统吞掉 —— 「跑没跑起来」肉眼看不出来，
     这正是历史上「假成功」的成因。

   ⚠️ 绝对不要靠「我这次记得先 set 一下」：本脚本把「剔除该变量」变成**默认行为**，
      并且**拒绝**在目标进程仍是 RUN_AS_NODE 的情况下继续。

   用法：
     node scripts\run-electron.js --app=<目录> [--shot=<png>] [--tab=<tab>]
                                  [--period=<p>] [--delay=<ms>] [--out-dir=<目录>]
                                  [--evidence=<路径>] [--role=app|probe]
                                  [--] [透传给 electron 的其它参数...]
   例：
     node scripts\run-electron.js --app=. --shot=shots\x.png --tab=reminders
     node scripts\run-electron.js --app=_probe-phase1 --role=probe
   =========================================================================== */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.join(__dirname, '..');

/* ---------------------------------------------------------------------------
   启动器自己的参数解析
   ⚠️ 这里曾经**只认 `--flag=value`**，于是 `--tick-seconds 2`（空格形式）里的 `2`
      会被当成**位置参数**丢掉、`tick-seconds` 退化成 true，最后 main.js 报
      「--tick-seconds 需要一个值」——而我从 PowerShell 传参时正好是空格形式。
      这跟用户早先抓到的 `--db` 缺值退化成 true 是**同一族**：
      当时我只修了 main.js / cli-flags.js，**漏了启动器这一份**（它自己实现了一份解析）。
      ⇒ 教训：解析逻辑有多份实现，就一定会有一份漏修。这里补齐空格形式。
   --------------------------------------------------------------------------- */
const NEEDS_VALUE = new Set([
  'app', 'role', 'out-dir', 'evidence', 'timeout-ms',
  'shot', 'shot-all', 'boot-report', 'probe', 'out', 'heartbeat', 'db',
  'popup-selftest', 'popup-render-test', 'tab', 'theme', 'quiet', 'period', 'probe-gui-fail', 'drill',
  'delay', 'window-size', 'user-data-dir', 'boot-select-task', 'probe-total-ms', 'quit-delay-ms', 'tick-seconds', 'exit-after', 'auto-exit-ms',
  'lock-suffix', 'respawn-hidden', 'respawn-heartbeat',
  // 赛题三：决策模式的开关也必须在这里登记一遍（解析逻辑有两份实现，漏一份就静默退化）
  'decide', 'agent-base-url', 'agent-model', 'agent-timeout-ms', 'aw-url',
  'popup-demo-texts',
]);

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i]);
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (!m) { rest.push(a); continue; }
    const name = m[1];
    if (m[2] !== undefined) { flags[name] = m[2]; continue; }
    // 空格形式：下一个不是开关 → 当值；否则才当纯开关
    const next = argv[i + 1];
    if (NEEDS_VALUE.has(name) && next !== undefined && !String(next).startsWith('--')) {
      flags[name] = String(next);
      i += 1;
    } else if (NEEDS_VALUE.has(name)) {
      flags[name] = true;              // 故意留成 true：让 main.js 响亮报错，别伪装成合法值
    } else {
      flags[name] = true;
    }
  }
  return { flags, rest };
}

const { flags, rest } = parseFlags(process.argv.slice(2));

const appDir = path.resolve(PROJECT_ROOT, String(flags.app || '.'));
const role = String(flags.role || 'app');
const outDir = path.resolve(PROJECT_ROOT, String(flags['out-dir'] || '_evidence'));
const evidencePath = flags.evidence
  ? path.resolve(PROJECT_ROOT, String(flags.evidence))
  : path.join(outDir, `launcher-${role}.json`);

// ---------------------------------------------------------------------------
// ① 构造「干净」的环境：显式剔除一切会把 electron 顶成普通 Node 的变量
// ---------------------------------------------------------------------------
const STRIPPED_VARS = ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_FORCE_IS_PACKAGED'];
const env = { ...process.env };
const strippedPresent = [];
for (const v of STRIPPED_VARS) {
  if (env[v] !== undefined) {
    strippedPresent.push(`${v}=${env[v]}`);
    delete env[v];
  }
}
// 本脚本自己也要在干净环境里判断（不依赖调用方 shell 的状态）
const targetStillDirty = env.ELECTRON_RUN_AS_NODE !== undefined;

// ---------------------------------------------------------------------------
// ② 解析 electron.exe
// ---------------------------------------------------------------------------
let electronExe = null;
try {
  electronExe = require('electron');           // 普通 Node 下就是 exe 绝对路径
} catch (e) {
  electronExe = null;
}
if (typeof electronExe !== 'string' || !fs.existsSync(electronExe)) {
  const fallback = path.join(PROJECT_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  electronExe = fs.existsSync(fallback) ? fallback : null;
}

const record = {
  generatedAt: new Date().toISOString(),
  role,
  appDir,
  electronExe,
  strippedVarsInThisShell: strippedPresent,
  targetStillDirty,
  args: [],
  exitCode: null,
  signal: null,
  stdout: '',
  stderr: '',
  note: '本文件由 scripts\\run-electron.js 写出。' +
        'ELECTRON_RUN_AS_NODE 已在 spawn 的 env 里被剔除，' +
        '被测进程应报 process.type=browser / require(electron)=object。',
};

function writeRecord() {
  try { fs.mkdirSync(path.dirname(evidencePath), { recursive: true }); } catch { /* ignore */ }
  fs.writeFileSync(evidencePath, JSON.stringify(record, null, 2), 'utf8');
}

if (!electronExe) {
  record.error = '找不到 electron.exe（node_modules\\electron\\dist\\electron.exe）。不要去删 .npmrc。';
  writeRecord();
  process.stderr.write(record.error + '\n');
  process.exit(2);
}

// ---------------------------------------------------------------------------
// ③ 拼参数：--app=<dir> 之后的 --xxx 原样透传给 electron（main.js 自己解析）
//
// ⚠️ 启动器自己也会犯「true 化」的错：`flags.db === true`（用户写了 `--db` 没给值）时
//    `${flags.db}` 会拼出字符串 `"--db=true"`，于是**下游再也看不出这是缺值**，
//    结果就是那个经典静默失败（库指向字面量 "true"）。
//    所以这里区分「开关」与「需要值的开关」：需要值的一律**保留用户原始写法**，
//    缺值就**原样往下传（不带 =）**，让 main.js 的参数校验去响亮报错。
// ---------------------------------------------------------------------------
const VALUED_FLAGS = {
  shot: (v) => path.resolve(PROJECT_ROOT, String(v)),
  'shot-all': (v) => path.resolve(PROJECT_ROOT, String(v)),
  'boot-report': (v) => path.resolve(PROJECT_ROOT, String(v)),
  probe: (v) => path.resolve(PROJECT_ROOT, String(v)),
  out: (v) => path.resolve(PROJECT_ROOT, String(v)),
  heartbeat: (v) => path.resolve(PROJECT_ROOT, String(v)),
  db: (v) => path.resolve(PROJECT_ROOT, String(v)),
  'popup-selftest': (v) => path.resolve(PROJECT_ROOT, String(v)),
  'popup-render-test': (v) => path.resolve(PROJECT_ROOT, String(v)),
  tab: (v) => String(v),
  theme: (v) => String(v),
  quiet: (v) => String(v),
  'probe-gui-fail': (v) => String(v),
  drill: (v) => String(v),
  'user-data-dir': (v) => String(v),
  'boot-select-task': (v) => String(v),
  'probe-total-ms': (v) => String(v),
  'quit-delay-ms': (v) => String(v),
  period: (v) => String(v),
  delay: (v) => String(v),
  'window-size': (v) => String(v),
  'tick-seconds': (v) => String(v),
  'exit-after': (v) => String(v),
  'auto-exit-ms': (v) => String(v),
  'lock-suffix': (v) => String(v),
  'respawn-hidden': (v) => path.resolve(PROJECT_ROOT, String(v)),
  'respawn-heartbeat': (v) => path.resolve(PROJECT_ROOT, String(v)),
};
const PURE_FLAGS = ['fresh', 'hidden', 'allow-real-write', 'no-popup', 'no-takeover', 'respawn-selftest', 'fullscreen', 'visible'];

const passThrough = [];
for (const name of PURE_FLAGS) {
  if (flags[name] === true) passThrough.push(`--${name}`);
}
for (const [name, map] of Object.entries(VALUED_FLAGS)) {
  const v = flags[name];
  if (v === undefined) continue;
  if (v === true) {
    // 用户写了 --db 却没给值 → **故意原样传下去**，交给 main.js 报错退出。
    // 绝不拼成 `--db=true`（那就是把缺值伪装成合法值）。
    passThrough.push(`--${name}`);
  } else {
    passThrough.push(`--${name}=${map(v)}`);
  }
}

/* ⚠️ **自动隔离 Electron 用户目录**（除非调用方显式指定了）。
   为什么必须自动化：默认 userData 与**用户正在跑的 GUI 共用**，于是子进程报
   `Unable to create cache / Unable to move the cache: 拒绝访问`（磁盘缓存被独占），
   然后**带着陈旧状态继续跑** —— 探针读到的窗口尺寸/几何根本不是这次启动的，
   现象是"同一份自检时而全绿时而全红"，而线索只在 stderr 一行英文里。
   放在这里（而不是各个自检脚本里）是为了让**将来新写的自检也不会漏**。 */
if (flags['user-data-dir'] === undefined) {
  const role = String(flags.role || 'probe').replace(/[^\w.-]+/g, '_');
  // ⚠️ 必须建在**工程根**，不能建在 --app 指向的目录里。
  //    为什么：--app 常常就是 app\src（发布目录），而 build-app.js 会把
  //    "发布清单里没有的东西"当作残留**删掉** —— userData 会一边被写一边被清，
  //    表现是 Electron 卡住不退出、截图/探针超时（实测 SIGTERM）。
  //    建在工程根下则被 .gitignore 的 /_probe-userdata/ 覆盖，构建脚本也不碰它。
  const udd = path.join(PROJECT_ROOT, '_probe-userdata', role);
  try { fs.mkdirSync(udd, { recursive: true }); } catch { /* 忽略 */ }
  passThrough.push(`--user-data-dir=${udd}`);
}
// 其余 --xxx 原样透传；但启动器自己的参数不能再往下传
const LAUNCHER_ONLY = ['app', 'role', 'out-dir', 'evidence', 'timeout-ms', ...PURE_FLAGS, ...Object.keys(VALUED_FLAGS)];
for (const [k, v] of Object.entries(flags)) {
  if (k === '__problems') continue;
  if (LAUNCHER_ONLY.includes(k)) continue;
  passThrough.push(v === true ? `--${k}` : `--${k}=${v}`);
}
passThrough.push(...rest);

record.args = [appDir, ...passThrough];
writeRecord();   // 先落一次盘：即使后面卡死/超时，也能看到参数与环境判定

// ---------------------------------------------------------------------------
// ④ 起进程（stdio: pipe 拿到原始输出）
// ---------------------------------------------------------------------------
const r = spawnSync(electronExe, record.args, {
  cwd: PROJECT_ROOT,
  env,                     // ← 干净环境
  encoding: 'utf8',
  timeout: Number(flags['timeout-ms'] || 90000),
  windowsHide: false,
});

record.exitCode = r.status;
record.signal = r.signal;
record.error = r.error ? String(r.error.message || r.error) : null;
record.stdout = r.stdout == null ? '' : String(r.stdout);
record.stderr = r.stderr == null ? '' : String(r.stderr);
record.finishedAt = new Date().toISOString();
writeRecord();

process.stdout.write(
  `[run-electron] role=${role} app=${appDir}\n` +
  `[run-electron] stripped in this shell: ${strippedPresent.length ? strippedPresent.join(', ') : '(none)'}\n` +
  `[run-electron] cleaned env for child: ELECTRON_RUN_AS_NODE=${env.ELECTRON_RUN_AS_NODE === undefined ? '(removed)' : env.ELECTRON_RUN_AS_NODE}\n` +
  `[run-electron] exit=${r.status} signal=${r.signal}\n` +
  `[run-electron] launcher evidence: ${evidencePath}\n`
);
process.exit(r.status == null ? 1 : r.status);

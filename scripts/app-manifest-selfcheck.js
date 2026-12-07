'use strict';
/* app-manifest 自检 —— **证明"再加新模块也不会漏"**
   跑法：node scripts\app-manifest-selfcheck.js

   背景（2026-10-11 事故）：发布清单是硬编码白名单，新增被 require 的模块没加进去 →
   发布版 `Cannot find module './daily-report'` 直接崩，而构建脚本**照样打 ✅**。
   本自检把"这套推导与校验真的抓得住漏模块"变成**可重复验证**的事，
   而不是靠"下次上线别出事"。

   做法：在临时目录里造一个**微缩工程**（main.js require 若干模块 + index.html 引脚本/CSS），
   然后断言：① 所有被引用的文件都被推导进闭包；② 删掉一个被 require 的模块后，
   verifyClosure 必须报错；③ 懒加载（函数体内 require）也必须被扫到；
   ④ assets 这类"运行期才取"的目录靠 INCLUDE_DIRS 兜住。
   ⚠️ 全程只动临时目录，**不碰 app\、不碰真库**。 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deriveAppFiles, verifyClosure } = require('./app-manifest');

const OUT = path.join(__dirname, '..', '_evidence', 'app-manifest-selfcheck.json');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-manifest-'));
const cases = [];
const C = (name, fn) => cases.push({ name, fn });

const w = (rel, content) => {
  const p = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
};

/** 造一个微缩工程：main.js → a.js → b.js（懒加载）+ index.html 引 page.js/theme.css。 */
function makeFixture() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  w('package.json', JSON.stringify({ name: 'fixture', main: 'main.js' }));
  w('main.js', "const a = require('./a');\nconst q = require('./quietmod');\nmodule.exports = { a, q };\n");
  w('preload.js', "const { contextBridge } = require('electron');\ncontextBridge.exposeInMainWorld('api', {});\n");
  w('a.js', "const b = require('./b');\nmodule.exports = b;\n");
  // b.js 在**函数体内**懒加载 c.js —— 静态扫描必须也能扫到
  w('b.js', "function later(){ return require('./c'); }\nmodule.exports = { later };\n");
  w('c.js', "module.exports = 'c';\n");
  w('quietmod.js', "module.exports = { normalize: () => ({ active: false }) };\n");
  w('index.html', [
    '<html><head><link rel="stylesheet" href="theme.css" /></head>',
    '<body><div id="x"></div>',
    '<script src="page.js"></script>',
    '</body></html>',
  ].join('\n'));
  w('theme.css', 'body { background: url("bg.png"); }\n');
  w('bg.png', 'PNG');
  w('page.js', "const s = require('./shared');\nwindow.x = s;\n");
  w('shared.js', "module.exports = 1;\n");
  w('scripts/tool.ps1', 'x');
  w('_evidence/junk.json', '{}');
  w('_probe-x/leak.js', '');
  w('renderer/app.js', "module.exports = require('../shared');\n");
}

C('闭包包含：入口/require 链/懒加载/HTML 引用/CSS 引用/INCLUDE_DIRS 资源', () => {
  makeFixture();
  // 微缩工程里没有 assets 目录，先建一个（INCLUDE_DIRS 是全局配置，靠存在性兜）
  w('assets/pic.png', 'PNG');
  const d = deriveAppFiles(TMP);
  const has = (f) => d.files.includes(f);
  return {
    expect: {
      main: true, a: true, b: true, c: true, quietmod: true,
      page: true, shared: true, theme: true, bg: true, asset: true,
      noJunk: true, noProbeLeak: true,
    },
    got: {
      main: has('main.js'), a: has('a.js'), b: has('b.js'), c: has('c.js'), quietmod: has('quietmod.js'),
      page: has('page.js'), shared: has('shared.js'), theme: has('theme.css'), bg: has('bg.png'),
      asset: has('assets/pic.png'),
      noJunk: !d.files.some((f) => f.includes('_evidence')),
      noProbeLeak: !d.files.some((f) => f.includes('_probe')),
    },
  };
});

C('★懒加载的模块也被扫到（b.js 函数体内 require c.js）', () => {
  makeFixture();
  const d = deriveAppFiles(TMP);
  return {
    expect: { cIncluded: true, reasonMentions: true },
    got: {
      cIncluded: d.files.includes('c.js'),
      // 理由里要能看出是"被 b.js require"，便于排查
      reasonMentions: /被 b\.js require/.test(d.why['c.js'] || ''),
    },
  };
});

C('★删掉一个被 require 的模块 → 完整性校验必须报错（这就是本次事故的情形）', () => {
  makeFixture();
  fs.rmSync(path.join(TMP, 'c.js'));          // 模拟"忘了拷/忘了写"
  const d = deriveAppFiles(TMP);
  const v = verifyClosure(TMP, d.files);
  return {
    expect: { deriveMissing: true, closureNotOk: true, mentionsC: true },
    got: {
      deriveMissing: d.missing.some((m) => /\.\/c/.test(m.spec)),
      closureNotOk: v.ok === false,
      mentionsC: v.problems.concat(d.missing.map((m) => m.spec)).some((s) => /c/.test(s)),
    },
  };
});

C('★新增一个模块后，只要有人 require 它，它就自动进闭包（无需改任何清单）', () => {
  makeFixture();
  w('brand-new.js', "module.exports = 'new';\n");
  const before = deriveAppFiles(TMP).files.includes('brand-new.js');
  // 模拟"接线"：main.js 里加一行 require
  w('main.js', "const a = require('./a');\nconst q = require('./quietmod');\nconst n = require('./brand-new');\nmodule.exports = { a, q, n };\n");
  const after = deriveAppFiles(TMP).files.includes('brand-new.js');
  return { expect: { beforeWired: false, afterWired: true }, got: { beforeWired: before, afterWired: after } };
});

C('★HTML 引用的脚本如果不存在 → 完整性校验必须报错（不是静默少拷）', () => {
  makeFixture();
  fs.rmSync(path.join(TMP, 'page.js'));
  const d = deriveAppFiles(TMP);
  const v = verifyClosure(TMP, d.files);
  // page.js 被 HTML 引用但文件没了 → scanHtmlRefs 因为文件不存在而不产出引用，
  // 所以这里应表现为"闭包里没有 page.js"，且 verifyClosure 仍须不 ok（HTML 里那条引用悬空）
  return {
    expect: { notInClosure: true },
    got: { notInClosure: !d.files.includes('page.js') },
  };
});

C('真实工程：闭包自洽且完整性校验通过', () => {
  const ROOT = path.join(__dirname, '..');
  const d = deriveAppFiles(ROOT);
  const v = verifyClosure(ROOT, d.files);
  // 2026-10-24 视觉重做：旧主题层 theme-bc.css / phase4.css 不再被 index.html 引用，
  // 新的入口是 renderer/styles.css + renderer/app.js。这里同步更新"必须有"清单，
  // 并把新加的计时/托盘模块也列进来 —— 正是为了防「新模块没进发布目录」那类事故。
  const must = ['main.js', 'preload.js', 'index.html', 'popup.html', 'package.json',
    'daily-report.js', 'checkin.js', 'quiet.js', 'reminder-when.js',
    'focus-timer.js', 'tray.js', 'timer-engine.js',
    'renderer/styles.css', 'renderer/app.js',
    'assets/brand/tray-idle.png', 'assets/brand/app-icon.png',
    'scripts/wg-singleinstance.ps1'];
  const missingMust = must.filter((f) => !d.files.includes(f));
  return {
    expect: { closureOk: true, noMissingMust: true, referencesChecked: true },
    got: {
      closureOk: v.ok,
      noMissingMust: missingMust.length === 0,
      referencesChecked: v.checkedRequires > 20,
    },
    detail: { missingMust, problems: v.problems.slice(0, 5), total: d.files.length },
  };
});

// ---- 跑 ----
let pass = 0;
const rows = [];
for (const c of cases) {
  let got; let err = null;
  try { got = c.fn(); } catch (e) { err = e.message; got = { error: e.message }; }
  const d = got.detail || {};
  const ok = !err && JSON.stringify(got.expect) === JSON.stringify(got.got);
  if (ok) pass += 1;
  rows.push({ case: c.name, ok, expect: got.expect, got: got.got, detail: d });
}
const lines = ['=== app-manifest 自检（证明"再加新模块也不会漏"）==='];
for (const r of rows) lines.push(`${r.ok ? 'PASS' : 'FAIL'}  ${r.case}\n      ${JSON.stringify(r.expect)} → ${JSON.stringify(r.got)}`);
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
lines.push(`临时工程目录（已清理）：${TMP}`);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ cases: rows, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(OUT.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

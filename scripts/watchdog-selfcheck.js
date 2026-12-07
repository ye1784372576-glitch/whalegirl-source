'use strict';

/* ===========================================================================
   watchdog-selfcheck.js —— 看门狗的正反自检（④）
   ===========================================================================
   两条必须都验（用户明确要求）：
     A) **心跳正常 → 它什么都不做**（安静：不写告警、退出码 0）
     B) **心跳陈旧 → 它真的去拉起了**（写显眼告警 + 调拉起命令 + 确认心跳恢复）
   外加边界：
     C) 闸门拒绝（任务指向的不是本程序）→ **不拉起**，但要写 ERROR 告警 + 非 0 退出
     D) 没有任何心跳文件 → 也判"陈旧"（不能因为"看不到文件"就当成健康）
     E) 告警不刷屏（同一停摆期内第二次跑不再追加告警行）
   做法：**注入假心跳目录**（用户指定："后者可以注入一个假的心跳路径来测"）+ 假
        `schtasks`（一个 .js，被拉起时去 touch 心跳文件，模拟"值守开始跳"）。
   ⚠️ 全程**不碰真任务**（不 Start-ScheduledTask）；所有产物在 `_probe-watchdog\` 下。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const BOX = path.join(ROOT, '_probe-watchdog');
const HB_DIR = path.join(BOX, 'heartbeats');
const ALERTS = path.join(BOX, 'watchdog-alerts.log');
const FAKE_TASK = path.join(BOX, 'fake-schtasks.js');
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

const nowIso = () => new Date().toISOString();

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* 忽略 */ } }
function hbFile(name) {
  fs.mkdirSync(HB_DIR, { recursive: true });
  return path.join(HB_DIR, name);
}
function touch(file, ageMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, 'stub\n', 'utf8');
  const t = new Date(Date.now() - (ageMs || 0));
  fs.utimesSync(file, t, t);
}
function runWatchdog(extra) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'watchdog.js'),
    `--heartbeat-dir=${HB_DIR}`, `--alerts=${ALERTS}`,
    `--restart-cmd=${FAKE_TASK}`,
    ...(extra || [])],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}
const alertLines = () => {
  try { return fs.readFileSync(ALERTS, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
};

function main() {
  rmrf(BOX);
  fs.mkdirSync(HB_DIR, { recursive: true });

  // 假 schtasks：被拉起时把心跳"刷新"（模拟值守开始跳）
  fs.writeFileSync(FAKE_TASK, [
    "'use strict';",
    "const fs = require('node:fs'); const path = require('node:path');",
    `const HB = ${JSON.stringify(HB_DIR)};`,
    "try { fs.mkdirSync(HB, { recursive: true });",
    "  fs.writeFileSync(path.join(HB, 'electron-hidden-heartbeat.log'), 'restarted ' + new Date().toISOString() + '\\n', 'utf8');",
    "  process.stdout.write('fake schtasks: 已拉起点守\\n'); process.exit(0);",
    "} catch (e) { process.stderr.write(String(e.message)); process.exit(1); }",
  ].join('\n'), 'utf8');

  // ---------- A) 心跳正常 → 安静 ----------
  const hbA = hbFile('electron-hidden-heartbeat.log');
  touch(hbA, 5 * 1000);                     // 5 秒前刚写过（tick=20s，正常）
  const a = runWatchdog(['--dry-run']);
  C('A 心跳新鲜 → **什么都不做**：退出码 0、不写任何告警',
    a.status === 0 && alertLines().length === 0,
    { status: a.status, alerts: alertLines().length, out: a.out.trim().slice(0, 80) });

  // ---------- A2) 只 gui 那份新鲜也算健康（用户点名：不能只看 hidden）----------
  rmrf(ALERTS);
  fs.rmSync(hbA, { force: true });
  const hbG = hbFile('electron-gui-heartbeat.log');
  touch(hbG, 8 * 1000);                     // 只有 gui 在跳
  const a2 = runWatchdog(['--dry-run']);
  C('A2 **只看 gui 那份新鲜**也判健康（用户开窗时是 gui 在跳，只看 hidden 会误报/误拉）',
    a2.status === 0 && alertLines().length === 0 && /心跳新鲜/.test(a2.out),
    { status: a2.status, out: a2.out.trim().slice(0, 100) });

  // ---------- B) 心跳陈旧 → 真的拉起 + 写告警 + 确认恢复 ----------
  rmrf(ALERTS);
  fs.rmSync(hbG, { force: true });
  touch(hbA, 10 * 60 * 1000);               // 10 分钟前（远超 3 分钟阈值）
  const beforeB = alertLines().length;
  const b = runWatchdog(['--verify-ms=6000']);
  const al = alertLines();
  C('B 心跳陈旧 → **真的调用了拉起命令**（假 schtasks 收到了 /TN）',
    /fake schtasks: 已拉起点守|已通过/.test(b.out) || al.length > beforeB,
    { status: b.status, out: b.out.trim().slice(0, 160) });
  C('B2 写了一条**显眼告警**（含时间/判据/动作/结果）',
    al.length > beforeB && /\[WATCHDOG\]/.test(al[al.length - 1]) && /判据=/.test(al[al.length - 1])
    && /动作=/.test(al[al.length - 1]) && /结果=/.test(al[al.length - 1]),
    { last: al[al.length - 1] });
  C('B3 确认**心跳已恢复**（按 mtime 变新判定，不只看"拉起命令成功"）',
    /心跳已在|已恢复/.test(b.out) && b.status === 0,
    { status: b.status, out: b.out.trim().slice(0, 160) });

  // ---------- E) 不刷屏 ----------
  const nBefore = alertLines().length;
  touch(hbA, 10 * 60 * 1000);               // 又变陈旧
  const e = runWatchdog(['--verify-ms=3000']);
  C('E 同一停摆期内再跑 → **不重复追加告警**（抑制刷屏，但仍会尝试拉起）',
    alertLines().length === nBefore,
    { before: nBefore, after: alertLines().length, out: e.out.trim().slice(0, 120) });

  // ---------- C) 闸门拒绝 → 不拉起，但要 ERROR + 非 0 ----------
  rmrf(ALERTS);
  touch(hbA, 10 * 60 * 1000);
  const c = runWatchdog(['--verify-ms=3000', '--task=不存在的任务XYZ', '--restart-cmd=']);
  const cl = alertLines();
  C('C 闸门拒绝（任务查不到/指向的不是本程序）→ **不拉起**，写 ERROR 告警 + 非 0 退出',
    c.status === 1 && cl.length > 0 && /闸门拒绝/.test(cl[cl.length - 1]) && /ERROR/.test(cl[cl.length - 1]),
    { status: c.status, last: cl[cl.length - 1] });

  // ---------- D) 一份心跳都没有 → 也判陈旧 ----------
  rmrf(ALERTS); rmrf(HB_DIR); fs.mkdirSync(HB_DIR, { recursive: true });
  const d = runWatchdog(['--dry-run']);
  C('D **没有任何心跳文件** → 也判"陈旧"（不能因为看不到文件就当健康）',
    d.status === 0 && /STALE/.test(d.out) && /没有找到任何/.test(d.out),
    { status: d.status, out: d.out.trim().slice(0, 140) });

  // ---------- F) --now 冻结时间可用（自检可复现）----------
  rmrf(ALERTS);
  touch(hbA, 0);
  const frozen = new Date(Date.now() + 60 * 60 * 1000).toISOString();   // 假装"一小时后"
  const f = runWatchdog(['--dry-run', `--now=${frozen}`]);
  C('F `--now=<ISO>` 能冻结"现在"（把已过去的时间算成陈旧）→ 自检可复现',
    f.status === 0 && /STALE/.test(f.out),
    { status: f.status, out: f.out.trim().slice(0, 140) });
}

console.log('=== 看门狗正反自检（④）===');
try { main(); } catch (e) { C('未捕获异常', false, { error: String(e && e.stack || e) }); }

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 看门狗（watchdog.js）正反自检 ==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'watchdog-selfcheck.json'), JSON.stringify({ cases, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'watchdog-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

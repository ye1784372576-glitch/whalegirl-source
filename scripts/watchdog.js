'use strict';

/* ===========================================================================
   watchdog.js —— 「值守还在跳吗？」看门狗
   ===========================================================================
   为什么要有它（2026-10-12 事故）：线上**停摆了 1 小时 47 分、漏了三条提醒**
   （23:00 / 23:30 / 23:50），而**没有任何人知道** —— GUI 走 handover 后没真的退出，
   隐藏实例让位给了一个"永远不干活的僵尸"，两个心跳文件都不再增长。
   让位逻辑本身该怎么修是另一件事（见 main.js 的 marker + 45s + 反转默认）；
   **这一条的职责是：无论以后因为什么原因停摆，都要有人（脚本）发现并拉起来。**

   判据：`_evidence\electron-*-heartbeat.log` 里**任意一份**在最近 N 分钟被写过。
     ⚠️ **必须看全部、不能只看 hidden**：用户开窗时是 `gui` 那份在跳，
        只看 hidden 会在"用户正开着窗口"时误报、并且会**去拉起一个不该起来的实例**。
   超阈值 → 先过**闸门**（任务存在/已启用/指向的就是本程序），再 `schtasks /Run`
           → 并往 `_evidence\watchdog-alerts.log` 写一条**显眼告警**。
   正常时 → **什么都不做、什么都不写**（安静）。

   用法：
     node scripts\watchdog.js                       # 正常巡检（给计划任务每 5 分钟调一次）
     node scripts\watchdog.js --dry-run             # 只看判据、不拉起（人工排查用）
     node scripts\watchdog.js --heartbeat-dir=<目录> --alerts=<文件>   # 自检注入用
     node scripts\watchdog.js --now=<ISO>           # 冻结"现在"（自检用）
     node scripts\watchdog.js --restart-cmd=<可执行> # 替换拉起方式（自检用）
   退出码：0 = 正常 或 已成功拉起；1 = 判据异常/闸门拒绝/拉起失败（都会写告警）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function flag(name, dflt) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  const eq = hit.indexOf('=');
  return eq < 0 ? true : hit.slice(eq + 1);
}

const HEARTBEAT_DIR = path.resolve(String(flag('heartbeat-dir', path.join(ROOT, '_evidence'))));
const ALERTS = path.resolve(String(flag('alerts', path.join(ROOT, '_evidence', 'watchdog-alerts.log'))));
/** 心跳"陈旧"的阈值。默认 3 分钟（用户指定）；tick=20s → 3 分钟 ≈ 9 个 tick，足够宽容。 */
const STALE_MS = Number(flag('stale-ms', 3 * 60 * 1000));
const TASK_NAME = String(flag('task', 'WhaleGirl-StudyAssistant'));
const APP_HINT = String(flag('app-path', 'WhaleGirl.Web'));
const DRY_RUN = flag('dry-run', false) === true;
const NOW = flag('now', null) ? new Date(String(flag('now', ''))) : new Date();
/** 同一停摆期内**别刷屏**：两次告警至少隔这么久。 */
const ALERT_MIN_GAP_MS = Number(flag('alert-gap-ms', 60 * 60 * 1000));
const RESTART_CMD = flag('restart-cmd', null);
/** 单次拉起后最多等多久确认"真的开始跳"（秒）。 */
const VERIFY_MS = Number(flag('verify-ms', 25000));

const SAY = (s) => process.stdout.write(s + '\n');

function appendAlert(rec) {
  try {
    fs.mkdirSync(path.dirname(ALERTS), { recursive: true });
    fs.appendFileSync(ALERTS,
      `${NOW.toISOString()} [WATCHDOG] ${rec.level} | 判据=${rec.criteria} | 动作=${rec.action} | 结果=${rec.result}\n`,
      'utf8');
  } catch { /* 告警都写不进去时也没别的办法 */ }
}

/** 最近一次告警时间（用于抑制刷屏） */
function lastAlertAt() {
  try {
    if (!fs.existsSync(ALERTS)) return null;
    const txt = fs.readFileSync(ALERTS, 'utf8').trim().split('\n');
    for (let i = txt.length - 1; i >= 0; i -= 1) {
      const m = /^(\S+)\s+\[WATCHDOG\]/.exec(txt[i]);
      if (m) return new Date(m[1]);
    }
    return null;
  } catch { return null; }
}

/** 收集所有心跳文件的 mtime；返回最新的一份与它是否够新 */
function inspectHeartbeats() {
  let files = [];
  try {
    files = fs.readdirSync(HEARTBEAT_DIR)
      .filter((n) => /^electron-.*heartbeat.*\.log$/.test(n))
      .map((n) => {
        const p = path.join(HEARTBEAT_DIR, n);
        try { return { name: n, mtime: fs.statSync(p).mtime }; } catch { return null; }
      })
      .filter(Boolean);
  } catch { /* 目录不存在 → 视为"看不到心跳" */ }

  if (!files.length) return { files, fresh: null, newest: null, reason: '没有找到任何 electron-*heartbeat*.log' };
  files.sort((a, b) => b.mtime - a.mtime);
  const newest = files[0];
  const ageMs = NOW.getTime() - newest.mtime.getTime();
  return { files, newest, ageMs, fresh: ageMs <= STALE_MS, reason: null };
}

/** 闸门：确认这个任务就是要拉的那个程序（防呆：别把别人的任务拉起来） */
function gateTask() {
  const q = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME, '/XML'], { encoding: 'utf8', windowsHide: true });
  const xml = String(q.stdout || '');
  if (q.status !== 0 || !xml) return { ok: false, why: `查询任务失败（status=${q.status}）：${String(q.stderr || '').trim().slice(0, 120)}` };
  if (!/<Command>/.test(xml)) return { ok: false, why: '任务 XML 里没有 <Command>' };
  if (!xml.includes(APP_HINT)) return { ok: false, why: `任务指向的不是本程序（XML 里找不到 ${APP_HINT}）` };
  const disabled = /<Enabled>false<\/Enabled>/i.test(xml);
  if (disabled) return { ok: false, why: '任务被显式禁用了' };
  const cmd = (/<Command>(.*?)<\/Command>/.exec(xml) || [])[1] || '';
  return { ok: true, why: '任务存在、已启用、且指向本程序', command: cmd };
}

/** 拉起 + 确认它真的开始跳（判据：心跳文件的 mtime 变新） */
function restartAndVerify(beforeMtime) {
  // `--restart-cmd` 传 `.js` 时用 node 跑它（自检的假 schtasks），传可执行名时直接跑
  const isJs = RESTART_CMD && /\.js$/i.test(String(RESTART_CMD));
  const cmd = RESTART_CMD ? (isJs ? process.execPath : String(RESTART_CMD)) : 'schtasks';
  const args = RESTART_CMD ? [String(RESTART_CMD), '/TN', TASK_NAME] : ['/Run', '/TN', TASK_NAME];
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
  const ok = r.status === 0;
  const detail = `${cmd} ${args.join(' ')} → status=${r.status} ${String(r.stdout || '').trim().slice(0, 80)} ${String(r.stderr || '').trim().slice(0, 80)}`;
  if (!ok) return { ok: false, detail };

  // 确认真的开始跳（别只看 schtasks 说"成功"）
  const t0 = Date.now();
  while (Date.now() - t0 < VERIFY_MS) {
    try {
      const now = fs.readdirSync(HEARTBEAT_DIR)
        .filter((n) => /^electron-.*heartbeat.*\.log$/.test(n))
        .map((n) => { try { return fs.statSync(path.join(HEARTBEAT_DIR, n)).mtimeMs; } catch { return 0; } });
      if (now.some((m) => m > (beforeMtime || 0) + 500)) {
        return { ok: true, detail: `${detail}；心跳已在 ${Math.round((Date.now() - t0) / 1000)}s 内恢复`, verified: true };
      }
    } catch { /* 忽略 */ }
    spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500'], { windowsHide: true });
  }
  return { ok: true, detail: `${detail}；但 ${Math.round(VERIFY_MS / 1000)}s 内**没看到心跳变新**`, verified: false };
}

(function main() {
  const hb = inspectHeartbeats();

  // ---- 正常：安静退出（不写任何日志）----
  if (hb.fresh === true) {
    if (DRY_RUN) SAY(`OK 心跳新鲜（最新 ${hb.newest.name}，${(hb.ageMs / 1000).toFixed(1)}s 前）→ 什么都不做`);
    return;                                   // exit 0
  }

  const criteria = hb.reason
    ? `看不到任何心跳文件（${HEARTBEAT_DIR}）：${hb.reason}`
    : `所有心跳都比阈值旧：最新 ${hb.newest.name} 是 ${(hb.ageMs / 1000 / 60).toFixed(1)} 分钟前`
      + `（阈值 ${(STALE_MS / 60000).toFixed(1)} 分钟，共 ${hb.files.length} 份）`;
  SAY(`STALE ${criteria}`);

  // ---- 抑制刷屏：同一停摆期内不重复写告警（但**仍然尝试拉起**）----
  const last = lastAlertAt();
  const quiet = last && (NOW.getTime() - last.getTime() < ALERT_MIN_GAP_MS);
  const note = quiet ? `（上次告警 ${last.toISOString()}，未重复写）` : '';

  if (DRY_RUN) {
    SAY(`[dry-run] 会做：闸门校验 → schtasks /Run /TN ${TASK_NAME} → 确认心跳恢复`);
    SAY(`[dry-run] 告警会写到 ${ALERTS}${note}`);
    return;
  }

  // ---- 闸门 ----
  const gate = gateTask();
  const beforeMtime = hb.newest ? hb.newest.mtime.getTime() : 0;
  if (!gate.ok) {
    const result = `**未拉起**：闸门拒绝（${gate.why}）`;
    appendAlert({ level: 'ERROR', criteria, action: `schtasks /Run /TN ${TASK_NAME}`, result });
    SAY(`ERROR ${result}`);
    process.exitCode = 1;
    return;
  }

  // ---- 拉起 + 确认 ----
  const rr = restartAndVerify(beforeMtime);
  const level = rr.ok && rr.verified ? 'ALERT' : (rr.ok ? 'WARN' : 'ERROR');
  const result = `${rr.detail}${rr.verified ? '' : ' ⚠️ 未确认恢复'}`;
  if (!quiet) {
    appendAlert({ level, criteria, action: `schtasks /Run /TN ${TASK_NAME}`, result });
  }
  SAY(`${level} ${result}${note}`);
  process.exitCode = (rr.ok && rr.verified) ? 0 : 1;
})();

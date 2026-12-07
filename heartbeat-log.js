'use strict';

/* ===========================================================================
   心跳日志轮转（2026-10-10）
   ===========================================================================
   起因：值守跑 17 小时就写了 3092 行 / 123 KB，按这个速率一年约 60 MB、150 万行——
   单文件无限长大，出问题时想翻最近的行都要先加载一个巨文件。

   规则（写死在这里，改阈值也改这一处）：
     · 触发条件：**行数 ≥ 10000 或 字节 ≥ 1 MB**（任一满足即轮转）
     · 旧文件改名：`<base>-YYYYMMDD-HHmmss.log`（带日期，便于按天清理）
     · 保留 **7 天**：比这更旧的轮转文件删掉
     · 轮转后**在新文件头写一行标记**，说明上一份在哪 —— 否则翻日志的人会以为历史丢了

   设计要点：
     · 只做**文件系统**操作，不碰 Electron，所以能脱离 GUI 单测。
     · 检查频率由调用方控制（main.js 每天只查一次），避免每 20 秒 stat 一遍。
     · 任何失败都**不能**影响主流程（心跳写不进去也不该把值守搞崩）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

const MAX_LINES = 10000;
const MAX_BYTES = 1024 * 1024;     // 1 MB
const KEEP_DAYS = 7;

const pad = (n) => String(n).padStart(2, '0');

function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 日志基名与轮转文件名的关系：heartbeat.log → heartbeat-20261010-181500.log */
function rotatedName(basePath, d = new Date()) {
  const dir = path.dirname(basePath);
  const base = path.basename(basePath, path.extname(basePath));
  const ext = path.extname(basePath) || '.log';
  return path.join(dir, `${base}-${stamp(d)}${ext}`);
}

function countLines(file) {
  try {
    const buf = fs.readFileSync(file);
    if (!buf.length) return 0;
    let n = 0;
    for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0x0a) n += 1;
    // 最后一行没有换行符也算一行
    if (buf[buf.length - 1] !== 0x0a) n += 1;
    return n;
  } catch { return -1; }
}

/**
 * 需要轮转吗？
 * @returns {{need:boolean, lines:number, bytes:number}}
 */
function inspect(file, opts = {}) {
  const maxLines = opts.maxLines || MAX_LINES;
  const maxBytes = opts.maxBytes || MAX_BYTES;
  if (!fs.existsSync(file)) return { need: false, lines: 0, bytes: 0 };
  const bytes = fs.statSync(file).size;
  const lines = countLines(file);
  return { need: lines >= maxLines || bytes >= maxBytes, lines, bytes };
}

/**
 * 需要就轮转；顺便清理超过保留期的旧轮转文件。
 * @returns {{rotated:boolean, from?:string, to?:string, lines?:number, bytes?:number, deleted:string[], kept:number}}
 */
function rotateIfNeeded(file, opts = {}) {
  const keepDays = opts.keepDays || KEEP_DAYS;
  const now = opts.now || new Date();
  const out = { rotated: false, deleted: [], kept: 0 };

  // ---- 清理过期轮转文件 ----
  try {
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file));
    const ext = path.extname(file) || '.log';
    const cutoff = now.getTime() - keepDays * 86400000;
    if (fs.existsSync(dir)) {
      for (const e of fs.readdirSync(dir)) {
        if (e === path.basename(file)) continue;
        const m = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{8}-\\d{6}${ext.replace('.', '\\.')}$`).exec(e);
        if (!m) continue;
        const p = path.join(dir, e);
        try {
          if (fs.statSync(p).mtimeMs < cutoff) { fs.rmSync(p, { force: true }); out.deleted.push(e); }
          else out.kept += 1;
        } catch { /* 单个文件出错不影响别的 */ }
      }
    }
  } catch { /* 清理失败不影响轮转 */ }

  // ---- 轮转 ----
  const info = inspect(file, opts);
  if (!info.need) return { ...out, rotated: false, lines: info.lines, bytes: info.bytes };

  const to = rotatedName(file, now);
  try {
    fs.renameSync(file, to);
    // 新文件头写一行标记：翻日志的人要能立刻知道上一份在哪
    fs.appendFileSync(file,
      `# 上一份心跳已轮转：${path.basename(to)}（${info.lines} 行 / ${(info.bytes / 1024).toFixed(1)} KB，`
      + `轮转于 ${now.toISOString()}）\r\n`, 'utf8');
    out.rotated = true;
    out.from = file;
    out.to = to;
    out.lines = info.lines;
    out.bytes = info.bytes;
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

/**
 * 按需检查（节流版）：同一个进程里最多每 `everyMs` 检查一次。
 * 生产用它 —— 每 20 秒 tick 都 stat 一遍没必要。
 */
function makeThrottledRotator(file, opts = {}) {
  const everyMs = opts.everyMs || 6 * 3600 * 1000;   // 默认 6 小时
  // last 初始化为 -Infinity：**第一次调用一定真的检查一次**。
  // （踩过：用 0 做初值时逻辑依赖"epoch 毫秒远大于 everyMs"这个巧合；
  //   换成显式 -Infinity，语义清楚，也不怕将来改单位。）
  let last = -Infinity;
  return function maybeRotate(now = new Date()) {
    const t = now.getTime();
    if (Number.isFinite(last) && t - last < everyMs) return null;
    last = t;
    try { return rotateIfNeeded(file, opts); } catch { return null; }
  };
}

module.exports = {
  MAX_LINES, MAX_BYTES, KEEP_DAYS,
  inspect, rotateIfNeeded, rotatedName, countLines, makeThrottledRotator,
};

'use strict';

/* ===========================================================================
   小督 MCP 工具服务（stdio · JSON-RPC 2.0）
   ===========================================================================
   为什么要有它（赛题三架构里的"两只手"）：
     Nexent 里的智能体不直接读库，它只通过两个工具与世界交互——
       read_today    读「今天到现在为止」的事实（只读）
       write_decision 把「这条提醒后来奏效没有」写回 decision_log
     这样"决策"与"数据"解耦，也解释了为什么进化是可能的：上下文里那条
     「上次催完他动没动」，就是 write_decision 写进去、read_today 读出来的。

   铁律（对齐仓库红线）：
     · 真库且未给 --allow-real-write 时**连可写连接都不建**，写工具直接报错；
     · stdout 只输出协议消息，一切日志走 stderr（否则会把 JSON-RPC 流打断）；
     · 任何异常都变成 JSON-RPC error 回包，不让进程挂掉。

   用法：node mcp-server.js --db=<库路径> [--allow-real-write] [--allow-write]
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const decisionLog = require('./decision-log');

const PROTOCOL = '2024-11-05';
const SERVER = { name: 'whalegirl-mcp', version: '0.1.0' };

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const DB_PATH = argOf('db', process.env.WHALEGIRL_DB || '');
const ALLOW_REAL_WRITE = process.argv.includes('--allow-real-write');
const ALLOW_WRITE = process.argv.includes('--allow-write') || ALLOW_REAL_WRITE;

if (!DB_PATH) {
  process.stderr.write('[mcp] 缺 --db=<库路径>\n');
  process.exit(2);
}

/* ---------------- 库 ---------------- */
let RO = null;          // 只读连接（读工具用）
let RW = null;          // 可写连接（写工具用；真库未授权时**不建**）

function ro() {
  if (!RO) {
    RO = new DatabaseSync(DB_PATH, { readOnly: true });
    try { RO.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
  }
  return RO;
}
function rw() {
  if (!ALLOW_WRITE) throw new Error('写工具未启用：未给 --allow-write（或 --allow-real-write），按红线不建可写连接');
  if (!RW) {
    const opened = decisionLog.open(DB_PATH, { allowWrite: true, allowRealWrite: ALLOW_REAL_WRITE });
    if (!opened.writable) throw new Error('拒绝写入：这是真库且未给 --allow-real-write');
    RW = opened.db;
  }
  return RW;
}

/* ---------------- 统计口径（与项目一致）---------------- */
const TZ = 8 * 3600 * 1000;
const p2 = (n) => String(n).padStart(2, '0');
const localDate = (ms) => {
  const d = new Date(ms + TZ);
  return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
};
function dayRange(dateStr) {
  const day = dateStr || localDate(Date.now());
  const start = Date.parse(day + 'T00:00:00+08:00');
  if (!Number.isFinite(start)) throw new Error('日期格式应形如 2026-11-15，收到：' + dateStr);
  return { day, start, end: start + 86400000 };
}

function readToday(args = {}) {
  const { day, start, end } = dayRange(args.date);
  const startIso = new Date(start).toISOString();
  const endIso = new Date(end).toISOString();
  const db = ro();

  const sessions = db.prepare(
    `SELECT started_at, duration_ms, actual_duration_ms, completed
       FROM timer_sessions
      WHERE phase='focus' AND julianday(started_at) >= julianday(?) AND julianday(started_at) < julianday(?)
      ORDER BY started_at`
  ).all(startIso, endIso)
    .map((s) => ({ t: Date.parse(s.started_at), ms: s.actual_duration_ms != null ? s.actual_duration_ms : s.duration_ms, completed: s.completed }))
    .filter((s) => Number.isFinite(s.t) && s.t >= start && s.t < end);

  const done = sessions.filter((s) => s.completed === 1);
  const focusMinutes = Math.round(done.reduce((a, s) => a + (s.ms || 0), 0) / 60000);

  let decisions = { total: 0, sent: 0, hits: 0, misses: 0, pending: 0, last: null };
  try {
    const rows = db.prepare(
      `SELECT at, send, source, outcome
         FROM decision_log
        WHERE julianday(at) >= julianday(?) AND julianday(at) < julianday(?)
        ORDER BY id`
    ).all(startIso, endIso)
      .filter((r) => { const t = Date.parse(r.at); return Number.isFinite(t) && t >= start && t < end; });
    decisions.total = rows.length;
    decisions.sent = rows.filter((r) => r.send === 1).length;
    decisions.hits = rows.filter((r) => r.outcome === 'hit').length;
    decisions.misses = rows.filter((r) => r.outcome === 'miss').length;
    decisions.pending = rows.filter((r) => r.send === 1 && r.outcome == null).length;
    const last = rows[rows.length - 1];
    decisions.last = last ? { at: last.at, send: last.send === 1, outcome: last.outcome, source: last.source } : null;
  } catch { /* 没有 decision_log 表时按 0 处理，不报错 */ }

  const reminders = db.prepare('SELECT time, label, enabled FROM reminders WHERE enabled=1 ORDER BY time').all();

  return {
    date: day,
    focus: { sessions: sessions.length, completed: done.length, minutes: focusMinutes },
    decisions,
    remindersEnabled: reminders.length,
    reminderTimes: reminders.map((r) => r.time),
    source: { db: path.basename(DB_PATH), generatedAt: new Date().toISOString() },
  };
}

function writeDecision(args = {}) {
  const pointKey = String(args.point_key || '').trim();
  const outcome = String(args.outcome || '').trim();
  if (!pointKey) throw new Error('缺 point_key（形如 2026-11-15T#rem-xxx）');
  if (!['hit', 'miss', 'unknown'].includes(outcome)) throw new Error("outcome 只能是 hit | miss | unknown");
  const n = decisionLog.resolveOutcome(rw(), pointKey, outcome);
  return { point_key: pointKey, outcome, updated: n, note: n === 0 ? '没有待回填的同名记录（可能已回填）' : 'ok' };
}

/* ---------------- MCP 协议 ---------------- */
const TOOLS = [
  {
    name: 'read_today',
    description: '读某一天（默认今天）的事实：番茄钟会话数与完成分钟、decision_log 的发送/命中/待回填、已启用的提醒钟点。只读。',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'YYYY-MM-DD，默认今天（UTC+8）' } },
      additionalProperties: false,
    },
  },
  {
    name: 'write_decision',
    description: '把某条决策的结果回填进 decision_log（hit=30 分钟内去汇报了，miss=没有，unknown=无法判断）。这是"进化"的数据来源。',
    inputSchema: {
      type: 'object',
      properties: {
        point_key: { type: 'string', description: '决策点键，形如 2026-11-15T#rem-1a76c1ca0973' },
        outcome: { type: 'string', enum: ['hit', 'miss', 'unknown'] },
      },
      required: ['point_key', 'outcome'],
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handleToolCall(id, params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  try {
    let out;
    if (name === 'read_today') out = readToday(args);
    else if (name === 'write_decision') out = writeDecision(args);
    else return fail(id, -32602, '未知工具：' + name);
    ok(id, { content: [{ type: 'text', text: JSON.stringify(out) }] });
  } catch (e) {
    // 工具级失败用 isError 回包（MCP 约定），不要把整个连接弄断
    ok(id, { content: [{ type: 'text', text: '错误：' + String(e.message || e) }], isError: true });
  }
}

function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (msg.jsonrpc !== '2.0') { if (id !== undefined) fail(id, -32600, '需要 jsonrpc 2.0'); return; }
  if (method === 'initialize') {
    return ok(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;   // 通知不需要回包
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: TOOLS });
  if (method === 'tools/call') return handleToolCall(id, params);
  if (id !== undefined) fail(id, -32601, '未知方法：' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { fail(null, -32700, 'JSON 解析失败'); continue; }
    try { handle(msg); } catch (e) { fail(msg && msg.id, -32603, String(e.message || e)); }
  }
});
process.stdin.on('end', () => { try { if (RO) RO.close(); if (RW) RW.close(); } catch { /* ignore */ } process.exit(0); });
process.stderr.write('[mcp] whalegirl-mcp 就绪 db=' + DB_PATH + ' write=' + (ALLOW_WRITE ? 'on' : 'off') + '\n');

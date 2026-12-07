'use strict';

/* ===========================================================================
   MCP 服务自检（起真子进程、走真 stdio、发真 JSON-RPC）
   ===========================================================================
   不 mock：验的是"另一个进程真按协议说话"。任一 CHECK fail → 退出码 1。
   =========================================================================== */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const decisionLog = require('../decision-log');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  console.log('CHECK ' + (cond ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  (' + detail + ')' : ''));
}

class Client {
  constructor(dbPath, extra = []) {
    this.proc = spawn(process.execPath, [path.join(__dirname, '..', 'mcp-server.js'), '--db=' + dbPath, ...extra], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = '';
    this.next = 1;
    this.waiters = new Map();
    this.badLines = 0;
    this.stderr = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (c) => {
      this.buf += c;
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch { this.badLines += 1; continue; }
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w(msg); }
      }
    });
    this.proc.stderr.on('data', (c) => { this.stderr += c; });
  }
  request(method, params) {
    const id = this.next++;
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error('timeout ' + method)); }, 5000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return p;
  }
  close() { try { this.proc.stdin.end(); } catch { /* ignore */ } setTimeout(() => { try { this.proc.kill(); } catch { /* ignore */ } }, 300); }
}

async function main() {
  const tmp = path.join(__dirname, '..', '_probe-decide');
  fs.mkdirSync(tmp, { recursive: true });
  const db = path.join(tmp, 'mcp.sqlite');
  for (const f of [db, db + '-wal', db + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  fs.copyFileSync('D:\\dsh\\华为ICT大赛\\_work\\db\\wg-copy.sqlite', db);

  // 造一条待回填的决策记录（send=1, outcome=null）
  const opened = decisionLog.open(db, { allowWrite: true });
  decisionLog.append(opened.db, {
    at: new Date().toISOString(), pointKey: '2026-11-15T#rem-mcp-test', context: { t: 1 },
    decision: { send: true, message: 'x', nextInMinutes: 45 }, source: 'agent', latencyMs: 7,
  });
  opened.db.close();

  // 独立口径：自己算今天完成分钟，用来跟工具返回值对账（不写死常数）
  const ro = new DatabaseSync(db, { readOnly: true });
  const TZ = 8 * 3600 * 1000;
  const day = new Date(Date.now() + TZ).toISOString().slice(0, 10);
  const start = Date.parse(day + 'T00:00:00+08:00');
  const rows = ro.prepare("SELECT started_at, duration_ms, actual_duration_ms, completed FROM timer_sessions WHERE phase='focus'").all()
    .map((s) => ({ t: Date.parse(s.started_at), ms: s.actual_duration_ms != null ? s.actual_duration_ms : s.duration_ms, done: s.completed }))
    .filter((s) => s.t >= start && s.t < start + 86400000 && s.done === 1);
  const expectMin = Math.round(rows.reduce((a, s) => a + (s.ms || 0), 0) / 60000);
  ro.close();

  // ① 只读服务器
  const ro1 = new Client(db);
  const init = await ro1.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sc', version: '1' } });
  check('initialize 回协议版本与能力', init.result && init.result.protocolVersion === '2024-11-05' && init.result.capabilities.tools, JSON.stringify(init.result && init.result.serverInfo));

  const list = await ro1.request('tools/list', {});
  const names = ((list.result || {}).tools || []).map((t) => t.name).sort();
  check('工具清单正好是 read_today + write_decision', names.length === 2 && names[0] === 'read_today' && names[1] === 'write_decision', names.join(','));

  const rt = await ro1.request('tools/call', { name: 'read_today', arguments: {} });
  const txt = rt.result && rt.result.content && rt.result.content[0] && rt.result.content[0].text;
  let data = null;
  try { data = JSON.parse(txt); } catch { /* ignore */ }
  check('read_today 返回可解析 JSON', !!data, String(txt).slice(0, 40));
  check('read_today 的专注分钟与独立口径一致', data && data.focus && data.focus.minutes === expectMin, (data && data.focus && data.focus.minutes) + ' vs ' + expectMin);
  check('read_today 里能看到待回填的决策', data && data.decisions && data.decisions.pending >= 1, JSON.stringify(data && data.decisions));

  const badName = await ro1.request('tools/call', { name: 'nope', arguments: {} });
  check('未知工具回 JSON-RPC error', badName.error && badName.error.code === -32602, JSON.stringify(badName.error));

  const noWrite = await ro1.request('tools/call', { name: 'write_decision', arguments: { point_key: '2026-11-15T#rem-mcp-test', outcome: 'hit' } });
  check('未给 --allow-write 时写工具被拒', noWrite.result && noWrite.result.isError === true, String((noWrite.result || {}).content || '').slice(0, 60));
  check('stdout 全是合法 JSON（没有杂讯）', ro1.badLines === 0, 'badLines=' + ro1.badLines);
  ro1.close();

  // ② 可写服务器（副本库）
  const rw1 = new Client(db, ['--allow-write']);
  await rw1.request('initialize', {});
  const w1 = await rw1.request('tools/call', { name: 'write_decision', arguments: { point_key: '2026-11-15T#rem-mcp-test', outcome: 'hit' } });
  const wd = JSON.parse(w1.result.content[0].text);
  check('允许写时回填成功且 updated=1', wd.updated === 1, JSON.stringify(wd));
  const w2 = await rw1.request('tools/call', { name: 'write_decision', arguments: { point_key: '2026-11-15T#rem-mcp-test', outcome: 'hit' } });
  check('重复回填不再改动（幂等）', JSON.parse(w2.result.content[0].text).updated === 0, '');
  const w3 = await rw1.request('tools/call', { name: 'write_decision', arguments: { point_key: 'x', outcome: 'maybe' } });
  check('非法 outcome 被拒', w3.result && w3.result.isError === true, '');
  rw1.close();

  // ③ 真库保护（**不打开可写连接**，只验判定函数）
  const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
  check('真库被识别为真库', decisionLog.isRealDb(REAL) === true, '');
  const guarded = decisionLog.open(REAL, { allowWrite: true });
  check('真库未授权时 open 返回不可写', guarded.writable === false, 'writable=' + guarded.writable);
  try { guarded.db.close(); } catch { /* ignore */ }

  const failed = results.filter((r) => !r.ok);
  fs.mkdirSync(path.join(__dirname, '..', '_evidence'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', '_evidence', 'mcp-selfcheck.log'),
    ['# mcp-server 自检 ' + new Date().toISOString(), ...results.map((r) => 'CHECK ' + (r.ok ? 'ok  ' : 'fail') + ' ' + r.name + (r.detail ? '  (' + r.detail + ')' : '')), 'SUMMARY pass=' + (results.length - failed.length) + '/' + results.length].join('\n') + '\n', 'utf8');
  console.log('SUMMARY pass=' + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

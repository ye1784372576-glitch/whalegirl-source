'use strict';

/* ===========================================================================
   decision-engine 自检（本地假服务器 + 假观察层 + 临时副本库，不联网）
   ===========================================================================
   验的是赛题三最容易翻车的四条：
     ① 智能体正常 → 用它的判断与文案；
     ② 智能体说"不发" → 真不发，且落库；
     ③ 智能体 500 / 连不上 / 超时 → **照常提醒**（断网演示那条预案就靠这个）；
     ④ 同一条提醒同一分钟内重复 tick → 不重复弹。
   =========================================================================== */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createEngine } = require('../decision-engine');
const { AgentClient } = require('../agent-client');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  console.log('CHECK ' + (cond ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  (' + detail + ')' : ''));
}

const VALID = { send: true, message: '先做 15 分钟，回来说一句', next_in_minutes: 45, reason: 'test-send' };
const SKIP = { send: false, message: '', next_in_minutes: 40, reason: 'test-skip' };

function startServer() {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const wrap = (content) => ({ choices: [{ message: { content } }] });
      if (req.url.includes('/ok')) return reply(200, wrap(JSON.stringify(VALID)));
      if (req.url.includes('/skip')) return reply(200, wrap(JSON.stringify(SKIP)));
      if (req.url.includes('/500')) return reply(500, { error: 'boom' });
      return reply(404, {});
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

const fakeAwOk = { snapshot: async () => ({ ok: true, afk: 'not-afk', foreground: { app: 'Code.exe', title: 'x', cat: 'dev' }, reportTodayMin: 5, lastReportGapMin: 90 }) };
const fakeAwDead = { snapshot: async () => ({ ok: false, error: 'econnrefused', afk: 'unknown', foreground: null, reportTodayMin: 0, lastReportGapMin: null }) };

async function main() {
  const tmpDir = path.join(__dirname, '..', '_probe-decide');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dbSrc = 'D:\\dsh\\华为ICT大赛\\_work\\db\\wg-copy.sqlite';
  const dbCopy = path.join(tmpDir, 'decide.sqlite');
  // ⚠️ 必须连 -wal/-shm 一起清：SQLite 会把残留 WAL 里的旧提交重放到新拷进来的库里，
  //    上一轮的记录就会"复活"，自检因此从 6 条变成 12 条（踩过）。
  for (const f of [dbCopy, dbCopy + '-wal', dbCopy + '-shm']) { try { fs.unlinkSync(f); } catch { /* 不存在就算了 */ } }
  fs.copyFileSync(dbSrc, dbCopy);
  const baseEngine = createEngine({ dbPath: dbCopy, reminders: [], allowWrite: true });
  const rowsBefore = Number(baseEngine.stats().total) || 0;
  baseEngine.close();

  const srv = await startServer();
  const port = srv.address().port;
  const base = 'http://127.0.0.1:' + port;
  const agent = (p, extra) => new AgentClient({ baseUrl: base + p, model: 'mock', timeoutMs: 250, retries: 0, ...extra });

  const now = new Date();
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const rem = (id) => ({ id, time: hhmm, label: '自检', enabled: 1 });

  let eng = createEngine({ dbPath: dbCopy, reminders: [rem('c1')], agent: agent('/ok'), aw: fakeAwOk, mode: 'agent', allowWrite: true });
  let r = await eng.tick(now);
  check('智能体正常 → 采用它的判断', r.fire === true && r.source === 'agent' && /15 分钟/.test(r.message || ''), 'source=' + r.source + ' msg=' + String(r.message || '').slice(0, 12));
  const r2 = await eng.tick(now);
  check('同分钟重复 tick 不重复弹', r2.fire === false, 'reason=' + r2.reason);

  eng = createEngine({ dbPath: dbCopy, reminders: [rem('c2')], agent: agent('/skip'), aw: fakeAwOk, mode: 'agent', allowWrite: true });
  r = await eng.tick(now);
  check('智能体说"不发" → 真不发', r.fire === false && r.reason === 'agent_skip', 'reason=' + r.reason);

  eng = createEngine({ dbPath: dbCopy, reminders: [rem('c3')], agent: agent('/500'), aw: fakeAwOk, mode: 'agent', allowWrite: true });
  r = await eng.tick(now);
  check('智能体 500 → 兜底照常提醒', r.fire === true && r.source === 'fallback' && /http_500/.test(r.error || ''), 'source=' + r.source + ' err=' + r.error);

  const t0 = Date.now();
  eng = createEngine({ dbPath: dbCopy, reminders: [rem('c4')], agent: new AgentClient({ baseUrl: 'http://127.0.0.1:1', model: 'mock', timeoutMs: 200, retries: 0 }), aw: fakeAwOk, mode: 'agent', allowWrite: true });
  r = await eng.tick(now);
  const cost = Date.now() - t0;
  check('断网 → 兜底照常提醒', r.fire === true && r.source === 'fallback', 'source=' + r.source + ' err=' + r.error);
  check('断网时不拖死（<1.5s）', cost < 1500, cost + 'ms');

  eng = createEngine({ dbPath: dbCopy, reminders: [rem('c5')], agent: agent('/ok'), aw: fakeAwDead, mode: 'agent', allowWrite: true });
  r = await eng.tick(now);
  check('观察层挂了仍然照常判（不崩）', r.fire === true && r.ctx.atDesk === null, 'atDesk=' + r.ctx.atDesk);

  eng = createEngine({ dbPath: dbCopy, reminders: [rem('c6')], agent: null, aw: fakeAwDead, mode: 'rule', allowWrite: true });
  r = await eng.tick(now);
  check('rule 模式等价于原时间表', r.fire === true && r.source === 'fallback', 'source=' + r.source);


  // ⑧ 结果回填（AW 说窗口内停留 120s → hit；10s → miss；拿不到 → 不写）
  const dlog = require('../decision-log');
  const ins = dlog.open(dbCopy, { allowWrite: true });
  const oldAt = new Date(Date.now() - 40 * 60000).toISOString();
  dlog.append(ins.db, { at: oldAt, pointKey: 'bf-hit', context: {}, decision: { send: true }, source: 'agent' });
  dlog.append(ins.db, { at: oldAt, pointKey: 'bf-miss', context: {}, decision: { send: true }, source: 'agent' });
  const seq = [120, 10];
  eng = createEngine({
    dbPath: dbCopy, reminders: [], mode: 'agent', allowWrite: true,
    aw: { snapshot: async () => ({ ok: false }), reportSecondsBetween: async () => seq.shift() },
  });
  const bf1 = await eng.backfill(Date.now(), 30);
  check('回填写了 2 条', bf1.written === 2, JSON.stringify(bf1));
  const o1 = ins.db.prepare("SELECT outcome FROM decision_log WHERE point_key='bf-hit'").get();
  const o2 = ins.db.prepare("SELECT outcome FROM decision_log WHERE point_key='bf-miss'").get();
  check('120s 判为 hit / 10s 判为 miss', o1 && o1.outcome === 'hit' && o2 && o2.outcome === 'miss', (o1 && o1.outcome) + '/' + (o2 && o2.outcome));
  const bf2 = await eng.backfill(Date.now(), 30);
  check('回填幂等（第二次无待回填）', bf2.checked === 0, JSON.stringify(bf2));
  ins.db.close();

  eng = createEngine({ dbPath: dbCopy, reminders: [], mode: 'agent', allowWrite: true });
  const st = eng.stats();
  const added = st.total - rowsBefore;
  check('本次运行新增 8 条决策记录', added === 8, 'added=' + added + ' (before=' + rowsBefore + ')');
  check('其中发送 7 条 / 跳过 1 条', st.sent === 7 && added - st.sent === 1, 'sent=' + st.sent + ' total=' + st.total);
  eng.close();

  srv.close();
  const failed = results.filter((x) => !x.ok);
  fs.mkdirSync(path.join(__dirname, '..', '_evidence'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', '_evidence', 'decision-engine-selfcheck.log'),
    ['# decision-engine 自检 ' + new Date().toISOString(), ...results.map((x) => 'CHECK ' + (x.ok ? 'ok  ' : 'fail') + ' ' + x.name + (x.detail ? '  (' + x.detail + ')' : '')), 'SUMMARY pass=' + (results.length - failed.length) + '/' + results.length].join('\n') + '\n', 'utf8');
  console.log('SUMMARY pass=' + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

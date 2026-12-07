'use strict';

/* ===========================================================================
   agent-client 自检（本机假服务器 · 不联网 · 不需要任何 API key）
   ===========================================================================
   验的是四条真红线：超时会不会卡死、失败会不会重试、胡说会不会被拦、调用方能不能拿到回退信号。
   判据机读：每行 CHECK <ok|fail> <名字>，任一 fail → 退出码 1（仓库约定）。
   =========================================================================== */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { AgentClient } = require('../agent-client');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  console.log('CHECK ' + (cond ? 'ok  ' : 'fail') + ' ' + name + (detail ? '  (' + detail + ')' : ''));
}

const VALID = { send: true, message: '先做 15 分钟', next_in_minutes: 45, reason: 'test' };

function startServer() {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url;
      const reply = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
      };
      const wrap = (content) => ({ choices: [{ message: { content } }] });
      if (url.includes('/ok')) return setTimeout(() => reply(200, wrap(JSON.stringify(VALID))), 30);
      if (url.includes('/slow')) return setTimeout(() => reply(200, wrap(JSON.stringify(VALID))), 1500);
      if (url.includes('/500')) return reply(500, { error: 'boom' });
      if (url.includes('/badjson')) return reply(200, wrap('这不是 JSON'));
      if (url.includes('/missing')) return reply(200, wrap(JSON.stringify({ send: true })));
      if (url.includes('/longmsg')) return reply(200, wrap(JSON.stringify({ ...VALID, message: 'x'.repeat(200) })));
      if (url.includes('/empty')) return reply(200, wrap(JSON.stringify({ send: true, message: '   ', next_in_minutes: 30 })));
      return reply(404, {});
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

const ctx = {
  at: '2026-11-15 21:00', dayKey: '2026-11-15', time: '21:00', weekday: 6, weekdayName: '周日',
  minutesSinceMidnight: 1260, isWeekend: true, isLateNight: false, atDesk: true, foreground: 'dev',
  reportTodayMin: 12, reportYdayMin: 40, lastReportGapMin: 55, focusTodayMin: 0,
  sentToday: 1, lastResult: 'miss', streakNoReportDays: 2, slotLabel: '晚间汇报',
};

async function main() {
  const srv = await startServer();
  const port = srv.address().port;
  const mk = (p, extra) => new AgentClient({ baseUrl: 'http://127.0.0.1:' + port + p, model: 'mock', timeoutMs: 300, retries: 0, ...extra });

  const ok = await mk('/ok').decide(ctx);
  check('正常返回被接受', ok.ok === true && ok.value.send === true && ok.value.nextInMinutes === 45, JSON.stringify(ok.error || ''));

  const slow = await mk('/slow').decide(ctx);
  check('超时被中断且不抛异常', slow.ok === false && slow.error === 'timeout', slow.error);

  const h500 = await mk('/500').decide(ctx);
  check('HTTP 500 变成可回退错误', h500.ok === false && /^http_500/.test(h500.error), h500.error);

  const retried = await mk('/500', { retries: 1 }).decide(ctx);
  check('失败会重试一次（attempts=2）', retried.ok === false && retried.attempts === 2, 'attempts=' + retried.attempts);

  const bad = await mk('/badjson').decide(ctx);
  check('非 JSON 被拦', bad.ok === false && bad.error === 'bad_json', bad.error);

  const missing = await mk('/missing').decide(ctx);
  check('缺字段被拦', missing.ok === false && /^invalid:/.test(missing.error), missing.error);

  const longmsg = await mk('/longmsg').decide(ctx);
  check('正文超长被拦', longmsg.ok === false && longmsg.error === 'invalid:message_too_long', longmsg.error);

  const empty = await mk('/empty').decide(ctx);
  check('send=true 但正文为空被拦', empty.ok === false && empty.error === 'invalid:message_empty', empty.error);

  const unconfigured = await new AgentClient({}).decide(ctx);
  check('未配置时直接判失败（不卡住）', unconfigured.ok === false && unconfigured.error === 'not_configured', unconfigured.error);

  srv.close();
  const failed = results.filter((r) => !r.ok);
  const logDir = path.join(__dirname, '..', '_evidence');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'agent-client-selfcheck.log'),
    ['# agent-client 自检 ' + new Date().toISOString(), ...results.map((r) => 'CHECK ' + (r.ok ? 'ok  ' : 'fail') + ' ' + r.name + (r.detail ? '  (' + r.detail + ')' : '')), 'SUMMARY pass=' + (results.length - failed.length) + '/' + results.length].join('\n') + '\n', 'utf8');
  console.log('SUMMARY pass=' + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

'use strict';

/* ===========================================================================
   演示用假智能体（OpenAI 兼容，本机端口，不联网、不花钱）
   ===========================================================================
   用途：演示与录屏时替 Nexent 应答，返回一条**固定但可配**的决策，
   让「新版本按状态判断」这件事在没有云端的环境里也能演。
   注意：它不做任何判断，回复是写死的——只在演示里用，不许拿它当实验结论。
   用法：node scripts\demo-agent.js --port=8799 --message="先做 15 分钟…"
   =========================================================================== */

const http = require('node:http');
const fs = require('node:fs');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const PORT = Number(argOf('port', '8799'));
// 文案优先取环境变量：PowerShell 里 --message="中文 带空格" 会被 Start-Process 拆成多个参数，
// 实测拿到的是“先做”（后半截丢了）。要自定义就用 WG_DEMO_MESSAGE。
const MESSAGE = process.env.WG_DEMO_MESSAGE || argOf('message', '先做 15 分钟，回来说一句');
const SEND = String(argOf('send', 'true')) !== 'false';
const NEXT = Number(argOf('next', '45'));
const DELAY = Number(argOf('delay-ms', '0'));
const LOG = argOf('log', '');

function logLine(s) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + s + '\n', 'utf8'); } catch { /* 演示脚本，写不进去也不该崩 */ }
}

const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const payload = JSON.stringify({
      send: SEND,
      message: SEND ? MESSAGE : '',
      next_in_minutes: NEXT,
      reason: 'demo-agent',
    });
    logLine('POST ' + req.url + ' body=' + body.length + ' -> ' + payload);
    const reply = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'demo', choices: [{ message: { role: 'assistant', content: payload } }] }));
    };
    if (DELAY > 0) setTimeout(reply, DELAY); else reply();
  });
});

srv.listen(PORT, '127.0.0.1', () => {
  console.log('[demo-agent] listening on http://127.0.0.1:' + PORT + '/v1  send=' + SEND + ' msg=' + JSON.stringify(MESSAGE));
  logLine('LISTEN ' + PORT);
});
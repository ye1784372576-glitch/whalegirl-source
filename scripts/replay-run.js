'use strict';

/* ===========================================================================
   回放实验：同一份决策点，跑不同策略，出 A/B 对比表
   ===========================================================================
   决策点 = 某天 × 某个提醒钟点（46 天 × 10 槽 = 460 点）。标签事后算：
   「该点之后 30 分钟内是否在汇报工具上停留 ≥60 秒」（ActivityWatch 判定）。

   策略（--policy=）：
     fixed  A 组：到点必响（原行为）
     rule   兜底规则版（智能体超时/断网时退回的那套；也是降级预案的实装）
     fake   假智能体：固定规则的确定性替身，**只用来验证管道**，不当实验结论
     remote 真智能体：OpenAI 兼容端点（Nexent / DeepSeek 官方 API 通用）

   用法：
     node scripts\\replay-run.js --data=<dataset.json> --policy=fixed
     node scripts\\replay-run.js --data=... --policy=remote --base-url=https://api.deepseek.com/v1 --model=deepseek-chat --api-key-env=DEEPSEEK_API_KEY --log-db=<副本库>
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { normalize } = require('../decision-context');
const { AgentClient } = require('../agent-client');
const decisionLog = require('../decision-log');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}
const has = (name) => process.argv.includes('--' + name);

const dataPath = argOf('data');
const policy = argOf('policy', 'fixed');
if (!dataPath) { console.error('缺 --data=<dataset.json>'); process.exit(2); }

const ds = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
const points = ds.points.slice().sort((a, b) => a.at - b.at);

/* ---------- 策略 ---------- */
const FIXED_TEXT = '该汇报学习进度了';
const SLEEP_TEXT = '该睡了，明天再说';

/** A 组：到点必响 */
const policyFixed = () => ({ send: true, message: FIXED_TEXT, nextInMinutes: 60, reason: '固定时间表' });

/**
 * 兜底规则版：不判断「他今天状态如何」，只避开明显不该发的情形。
 * 这是智能体失败时真正兜底的那套，所以必须保守。
 */
function makeRulePolicy() {
  let lastSentAt = -Infinity;
  return (ctx, raw) => {
    if (!ctx.atDesk) return { send: false, message: '', nextInMinutes: 30, reason: '不在电脑前' };
    if (ctx.isLateNight) {
      if (ctx.time >= '23:40') return { send: true, message: SLEEP_TEXT, nextInMinutes: 60, reason: '深夜只发睡觉提醒' };
    }
    if (raw.at - lastSentAt < 45 * 60000) return { send: false, message: '', nextInMinutes: 20, reason: '距上条不足45分钟' };
    if (ctx.sentToday >= 4) return { send: false, message: '', nextInMinutes: 60, reason: '今日已发够4条' };
    lastSentAt = raw.at;
    return { send: true, message: FIXED_TEXT, nextInMinutes: 60, reason: '规则兜底' };
  };
}

/** 上限参考：只在"事后确认会奏效"的点发送（用到了标签，属于作弊，只用来标出天花板） */
const policyOracle = (p) => (p.labelDs30
  ? { send: true, message: '（上限参考）', nextInMinutes: 60, reason: 'oracle' }
  : { send: false, message: '', nextInMinutes: 30, reason: 'oracle' });

/** 假智能体：确定性、可复现，只为验证管道（不做实验结论） */
const fakePolicy = (ctx) => {
  if (ctx.atDesk !== true) return { send: false, message: '', nextInMinutes: 30, reason: 'fake:不在' };
  if (ctx.foreground === 'report') return { send: false, message: '', nextInMinutes: 45, reason: 'fake:已在汇报' };
  if (ctx.reportTodayMin >= 60) return { send: false, message: '', nextInMinutes: 60, reason: 'fake:今日已够' };
  if (ctx.minutesSinceMidnight < 18 * 60 && ctx.minutesSinceMidnight > 13 * 60) return { send: false, message: '', nextInMinutes: 45, reason: 'fake:午后不催' };
  if (ctx.sentToday >= 3) return { send: false, message: '', nextInMinutes: 60, reason: 'fake:已发3条' };
  return { send: true, message: '先做 15 分钟，然后跟我说说进度', nextInMinutes: 45, reason: 'fake:可催' };
};

/* ---------- 跑一遍 ---------- */
async function run() {
  let client = null;
  if (policy === 'remote') {
    const keyEnv = argOf('api-key-env', 'DEEPSEEK_API_KEY');
    client = new AgentClient({
      baseUrl: argOf('base-url', ''),
      apiKey: argOf('api-key', process.env[keyEnv] || ''),
      model: argOf('model', ''),
      timeoutMs: Number(argOf('timeout-ms', '3000')),
      retries: Number(argOf('retries', '1')),
    });
    if (!client.configured) { console.error('remote 策略需要 --base-url / --model / 以及 api key'); process.exit(2); }
  }
  const rule = makeRulePolicy();
  const concurrency = Math.max(1, Number(argOf('concurrency', '4')));

  const logDbPath = argOf('log-db', '');
  let log = null;
  if (logDbPath) {
    log = decisionLog.open(logDbPath, { allowWrite: true });
    if (!log.writable) { console.error('log-db 打不开可写连接（真库需 --allow-real-write）'); process.exit(2); }
    console.log('[log] decision_log 已就绪 -> ' + logDbPath);
  }

  // 每日状态：sentToday / lastResult / streak
  const state = new Map(); // day -> {sentToday, lastResult, streak}
  const dayState = (day) => {
    if (!state.has(day)) state.set(day, { sentToday: 0, lastResult: null });
    return state.get(day);
  };
  const streakBefore = (day) => {
    const days = [...state.keys()].sort();
    const i = days.indexOf(day);
    let n = 0;
    for (let k = i - 1; k >= 0; k -= 1) {
      const s = state.get(days[k]);
      if (s && s.lastResult === 'hit') break;
      n += 1;
      if (n > 30) break;
    }
    return n;
  };

  const decided = [];
  const work = async (p) => {
    const st = dayState(p.day);
    const ctx = normalize(p, {
      sentToday: st.sentToday,
      lastResult: st.lastResult,
      streakNoReportDays: streakBefore(p.day),
    });
    let out;
    let source = policy;
    let latencyMs = 0;
    let error = null;
    if (policy === 'fixed') out = policyFixed(ctx, p);
    else if (policy === 'rule') out = rule(ctx, p);
    else if (policy === 'fake') out = fakePolicy(ctx, p);
    else if (policy === 'oracle') out = policyOracle(p);
    else {
      const r = await client.decide(ctx);
      latencyMs = r.latencyMs || 0;
      if (r.ok) out = r.value;
      else {
        // 智能体失败 → 退回规则版（真实产品的兜底路径）
        out = rule(ctx, p);
        source = 'fallback';
        error = r.error;
      }
    }
    st.sentToday += out.send ? 1 : 0;
    st.lastResult = out.send ? (p.labelDs30 ? 'hit' : 'miss') : st.lastResult;
    decided.push({ p, ctx, out, source, latencyMs, error });
    if (log) {
      decisionLog.append(log.db, {
        at: new Date(p.at).toISOString(),
        pointKey: p.id,
        context: ctx,
        decision: out,
        source,
        outcome: out.send ? (p.labelDs30 ? 'hit' : 'miss') : null,
        latencyMs,
        error,
      });
    }
  };

  // 串行保证状态演化确定性；remote 用有限并发但在同一天内保序
  if (policy === 'remote' && concurrency > 1) {
    const byDay = new Map();
    for (const p of points) { if (!byDay.has(p.day)) byDay.set(p.day, []); byDay.get(p.day).push(p); }
    for (const [, list] of [...byDay].sort()) {
      const chunks = [];
      for (let i = 0; i < list.length; i += concurrency) chunks.push(list.slice(i, i + concurrency));
      for (const c of chunks) await Promise.all(c.map(work));  // 并发只影响延迟，不影响 send 计数之外的状态
    }
  } else {
    for (const p of points) await work(p);
  }

  /* ---------- 指标 ---------- */
  const sent = decided.filter((d) => d.out.send);
  const hits = sent.filter((d) => d.p.labelDs30);
  const aHits = points.filter((p) => p.labelDs30);
  const keptHits = aHits.filter((p) => decided.find((d) => d.p.id === p.id && d.out.send));
  const afkSent = sent.filter((d) => d.p.afk !== 'not-afk');
  const pct = (a, b) => (b ? +(100 * a / b).toFixed(1) : 0);
  const byHour = {};
  for (const d of sent) {
    const h = d.p.slot.slice(0, 2);
    byHour[h] = byHour[h] || { sent: 0, hit: 0 };
    byHour[h].sent += 1;
    if (d.p.labelDs30) byHour[h].hit += 1;
  }

  const summary = {
    policy,
    points: points.length,
    sent: sent.length,
    hits: hits.length,
    convRate: pct(hits.length, sent.length),
    afkSent: afkSent.length,
    afkRate: pct(afkSent.length, sent.length),
    recall: pct(keptHits.length, aHits.length),
    keptHits: keptHits.length,
    aHits: aHits.length,
    interruptsPerHit: hits.length ? +(sent.length / hits.length).toFixed(2) : null,
    avgSentPerDay: +(sent.length / [...new Set(points.map((p) => p.day))].length).toFixed(2),
    fallback: decided.filter((d) => d.source === 'fallback').length,
    byHour,
  };

  const lines = [];
  lines.push('# 回放实验结果 · policy=' + policy);
  lines.push('');
  lines.push('| 指标 | 数值 |');
  lines.push('|---|---|');
  lines.push('| 决策点总数 | ' + summary.points + ' |');
  lines.push('| 发送次数 | ' + summary.sent + ' |');
  lines.push('| 有效（30 分钟内去汇报） | ' + summary.hits + ' |');
  lines.push('| 转化率 | ' + summary.convRate + '% |');
  lines.push('| 白催（发送时不在电脑前） | ' + summary.afkSent + '（' + summary.afkRate + '%） |');
  lines.push('| 召回（A 组命中里保住了多少） | ' + summary.keptHits + '/' + summary.aHits + ' = ' + summary.recall + '% |');
  lines.push('| 每换 1 次有效汇报要打扰几次 | ' + summary.interruptsPerHit + ' |');
  lines.push('| 日均发送 | ' + summary.avgSentPerDay + ' |');
  if (policy === 'remote') lines.push('| 回退到规则版的次数 | ' + summary.fallback + ' |');

  const outBase = argOf('out', path.join(path.dirname(dataPath), 'replay-' + policy));
  fs.writeFileSync(outBase + '.json', JSON.stringify({ summary, decided: decided.map((d) => ({ id: d.p.id, send: d.out.send, message: d.out.message, reason: d.out.reason, source: d.source, error: d.error, labelDs30: d.p.labelDs30, afk: d.p.afk, slot: d.p.slot })) }, null, 1), 'utf8');
  fs.writeFileSync(outBase + '.md', lines.join('\n') + '\n', 'utf8');
  console.log(lines.join('\n'));
  if (log) {
    const st = decisionLog.stats(log.db);
    console.log('\n[decision_log] total=' + st.total + ' sent=' + st.sent + ' hits=' + st.hits + ' convRate=' + st.convRate + '% fallbackRate=' + st.fallbackRate + '%');
    log.db.close();
  }
  console.log('\n-> ' + outBase + '.json / .md');
}

run().catch((e) => { console.error(e); process.exit(1); });

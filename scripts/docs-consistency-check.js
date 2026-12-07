'use strict';

/* ===========================================================================
   文档一致性自检：材料里出现的数字，必须能从数据里重新算出来
   ===========================================================================
   为什么需要：同一个数字会出现在技术文档、PPT、素材说明、答辩台本四个地方，
   改了数据忘了改文档，评委会当场发现「你自己都对不上」。
   用法：node scripts\\docs-consistency-check.js --data=<json目录> --doc=<html> --pptx-text=<txt>
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const DATA = argOf('data', '');
const DOC = argOf('doc', '');
const PPT = argOf('pptx-text', '');
if (!DATA || !DOC) { console.error('缺 --data 或 --doc'); process.exit(2); }

const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const ds = load(path.join(DATA, 'replay-dataset.json'));
const fixed = load(path.join(DATA, 'replay-fixed.json'));
const rule = load(path.join(DATA, 'replay-rule.json'));
const oracle = load(path.join(DATA, 'replay-oracle.json'));
const deliv = load(path.join(DATA, 'delivery-records.json'));

// —— 从数据重算期望值（不写死） ——
const total = deliv.total;
const rows = deliv.records || [];
const away = rows.filter((r) => !r.present).length;
const presentRate = (100 * away / total).toFixed(1) + '%';
const holds = rows.map((r) => r.hold || 0);
const hold60 = holds.filter((h) => h >= 60).length;
const holdMin = Math.round(holds.reduce((a, b) => a + b, 0) / 60);
const A = fixed.summary, R = rule.summary, O = oracle.summary;

// scope：both = 文档与 PPT 都必须出现（核心论据）；doc = 长报告里有即可（14 页放不下全部）
const facts = [
  ['送达次数', String(total), 'both'],
  ['白催比例', presentRate, 'both'],
  ['决策点数', String(ds.summary.points), 'both'],
  ['A 组发送', String(A.sent), 'both'],
  ['A 组命中', String(A.hits), 'both'],
  ['A 组转化率', A.convRate.toFixed(1) + '%', 'both'],
  ['A 组打扰比', A.interruptsPerHit.toFixed(2), 'both'],
  ['规则版召回', R.recall.toFixed(1) + '%', 'both'],
  ['上限打扰比', O.interruptsPerHit.toFixed(2), 'both'],
  ['弹窗占前台≥60s 次数', String(hold60), 'both'],
  ['弹窗占前台累计分钟', String(holdMin), 'both'],
  ['A 组白催次数', String(A.afkSent), 'doc'],
  ['规则版发送', String(R.sent), 'doc'],
  ['规则版命中', String(R.hits), 'doc'],
];

const docText = fs.readFileSync(DOC, 'utf8');
const pptText = PPT && fs.existsSync(PPT) ? fs.readFileSync(PPT, 'utf8') : '';

const results = [];
for (const [name, val, scope] of facts) {
  const inDoc = docText.includes(val);
  const inPpt = scope === 'doc' || !pptText || pptText.includes(val);
  results.push({ name, val, inDoc, inPpt, ok: inDoc && inPpt });
  console.log('CHECK ' + (inDoc && inPpt ? 'ok  ' : 'MISS') + ' ' + name + ' = ' + val
    + (inDoc ? '' : ' [文档里没有]') + (inPpt ? '' : ' [PPT里没有]'));
}

const bad = results.filter((r) => !r.ok);
console.log('SUMMARY ' + (results.length - bad.length) + '/' + results.length + ' 一致');
process.exit(bad.length ? 1 : 0);
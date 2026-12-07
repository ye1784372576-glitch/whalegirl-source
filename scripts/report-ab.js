'use strict';

/* ===========================================================================
   把回放结果拼成一张 A/B 对比表（Markdown + HTML）
   ===========================================================================
   输入：replay-run.js 产出的若干 *.json（policy=fixed/rule/oracle/remote）
   输出：对比表.md 与 对比表.html，数字全部来自 json，不手填。
   用法：node scripts\\report-ab.js --dir=<json 所在目录> --out=<输出目录>
   说明：标签写错的策略会被标出来（例如用假端点跑的 remote 不是实验结果）。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}

const DIR = argOf('dir', path.join(__dirname, '..', '_work', 'out'));
const OUT = argOf('out', DIR);
const NAMES = {
  fixed: 'A 组 · 固定时间表',
  rule: '规则兜底版（降级预案）',
  oracle: '上限参考（事后最优）',
  remote: 'B 组 · 智能体',
};

function load(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const rows = [];
for (const [policy, label] of Object.entries(NAMES)) {
  const f = path.join(DIR, 'replay-' + (policy === 'remote' ? 'agent' : policy) + '.json');
  const alt = path.join(DIR, 'replay-' + policy + '.json');
  const j = load(fs.existsSync(f) ? f : alt);
  if (!j || !j.summary) continue;
  rows.push({ policy, label, s: j.summary });
}
if (!rows.length) { console.error('没找到任何 replay-*.json（先跑 replay-run.js）'); process.exit(2); }

const mock = rows.find((r) => r.policy === 'remote' && r.s.fallback === 0 && r.s.sent === rows.find((x) => x.policy === 'fixed').s.sent);
const pct = (v) => (v == null ? '-' : Number(v).toFixed(1) + '%');

const header = ['策略', '发送', '有效', '转化率', '白催', '召回', '打扰/有效'];
const body = rows.map((r) => [
  r.label,
  String(r.s.sent),
  String(r.s.hits),
  pct(r.s.convRate),
  r.s.afkSent + '（' + pct(r.s.afkRate) + '）',
  r.s.keptHits + '/' + r.s.aHits + ' = ' + pct(r.s.recall),
  r.s.interruptsPerHit == null ? '-' : String(r.s.interruptsPerHit),
]);

const notes = [
  '决策点：' + rows[0].s.points + ' 个（某天 × 某提醒钟点）',
  '标签：该点之后 30 分钟内是否在汇报工具上停留 ≥60 秒，由 ActivityWatch 判定',
  '这是离线回放，不是真人 A/B；样本单人、结论只覆盖这一个用户',
];
if (mock) notes.push('⚠️ 当前 B 组行来自**假端点**（本地 mock，恒答“发”），只能证明管道通，不是实验结果');

const md = [
  '# A/B 对比表（自动生成）',
  '',
  '> 由 scripts/report-ab.js 从 replay-*.json 生成，数字不手填。',
  '',
  '| ' + header.join(' | ') + ' |',
  '|' + header.map(() => '---').join('|') + '|',
  ...body.map((r) => '| ' + r.join(' | ') + ' |'),
  '',
  ...notes.map((n) => '- ' + n),
].join('\n');

const html = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>A/B 对比表</title>',
  '<style>body{font:16px/1.7 -apple-system,"Microsoft YaHei",sans-serif;max-width:900px;margin:40px auto;padding:0 20px;color:#1b1f24}',
  'table{border-collapse:collapse;width:100%;margin:16px 0}th,td{border:1px solid #e3e8ee;padding:8px 10px;text-align:left}',
  'th{background:#f6f8fb}td:nth-child(n+2){text-align:right;font-variant-numeric:tabular-nums}',
  '.warn{color:#b45309;background:#fffbe8;border-left:3px solid #b45309;padding:8px 12px;margin:12px 0}',
  '.note{color:#5b6672;font-size:14px}</style></head><body>',
  '<h1>A/B 对比表</h1>',
  '<p class="note">由 scripts/report-ab.js 自动生成，数字不手填。</p>',
  '<table><thead><tr>' + header.map((h) => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>',
  ...body.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>'),
  '</tbody></table>',
  '<div class="warn">' + notes.filter((n) => n.startsWith('⚠️')).join('<br>') + '</div>',
  '<p class="note">' + notes.filter((n) => !n.startsWith('⚠️')).join('<br>') + '</p>',
  '</body></html>',
].join('\n');

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, '对比表.md'), md + '\n', 'utf8');
fs.writeFileSync(path.join(OUT, '对比表.html'), html, 'utf8');
console.log(md);
console.log('\n-> ' + path.join(OUT, '对比表.md') + ' / 对比表.html');
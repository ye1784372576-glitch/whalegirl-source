'use strict';
/* 快速 dump：某页的 innerText（用于写断言前先看真实文本 —— 这条我们栽过多次） */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const which = process.argv[2] || 'reminders';
const ROOT = path.join(__dirname, '..');
const out = `_evidence/dump-${which}.json`;
fs.rmSync(path.join(ROOT, out), { force: true });
spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'), '--app=.', '--role=dump',
  `--probe=_evidence/probe-directions.json`, `--out=${out}`, '--delay=1400', '--timeout-ms=150000',
  '--fresh', '--no-popup', '--no-takeover', '--lock-suffix=_probe'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
const j = JSON.parse(fs.readFileSync(path.join(ROOT, out), 'utf8'));
for (const r of j.results) {
  const t = (r.probe.text || '').replace(/\s+/g, ' ');
  console.log(`--- ${r.name} (tab=${r.probe.tab}) ---`);
  console.log(t.slice(0, 320));
  if (/统计/.test(r.name)) {
    console.log('   headFit=', JSON.stringify(r.probe.headFit));
    console.log('   checkinCard=', JSON.stringify(r.probe.checkinCard));
  }
  if (r.probe.newControls) console.log('   newControls=', JSON.stringify(r.probe.newControls).slice(0, 300));
}

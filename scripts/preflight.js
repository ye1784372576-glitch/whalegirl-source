'use strict';

/* ===========================================================================
   提交前总检查（一条命令，全绿才叫可提交）
   ===========================================================================
   它回答的是「今天能不能交」，不是「代码写得好不好」：
     ① 四件交付物在不在、页数对不对；② 一致性自检过不过；
     ③ 代码包有没有夹带个人数据；④ 真库、计划任务有没有被动过；
     ⑤ 有没有残留进程在后台跑。
   用法：node scripts\\preflight.js [--repo=<仓库>] [--out=<交付目录>] [--data=<json目录>]
   判据全部机读：任一项失败 → 退出码 1。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : dflt;
}
const REPO = argOf('repo', path.join(__dirname, '..'));
const OUT = argOf('out', path.join(REPO, '..', 'dsh', '华为ICT大赛'));
const DATA = argOf('data', path.join(OUT, '_work', 'out'));
const REAL_DB = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail: detail == null ? '' : String(detail) });
  console.log('CHECK ' + (ok ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  (' + detail + ')' : ''));
};

/* ---- 1. PDF 页数（直接读字节，不依赖任何库）---- */
function pdfPages(file) {
  const b = fs.readFileSync(file).toString('latin1');
  return (b.match(/\/Type\s*\/Page[^s]/g) || []).length;
}

/* ---- 2. 极简 zip 目录解析（只为了数 pptx 里有几页）---- */
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const tail = Buffer.alloc(Math.min(size, 66 * 1024));
  fs.readSync(fd, tail, 0, tail.length, size - tail.length);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) { fs.closeSync(fd); throw new Error('不是 zip（找不到 EOCD）'); }
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOff = tail.readUInt32LE(eocd + 16);
  const cd = Buffer.alloc(Math.min(cdSize, size));
  fs.readSync(fd, cd, 0, cd.length, cdOff);
  fs.closeSync(fd);
  const names = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i += 1) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const nlen = cd.readUInt16LE(p + 28);
    const elen = cd.readUInt16LE(p + 30);
    const clen = cd.readUInt16LE(p + 32);
    names.push(cd.slice(p + 46, p + 46 + nlen).toString('utf8'));
    p += 46 + nlen + elen + clen;
  }
  return names;
}

/* ---- 3. 真库指纹（共享读，不会因持锁失败）---- */
function dbFingerprint(file) {
  const fd = fs.openSync(file, 'r');
  const h = crypto.createHash('sha256');
  const buf = Buffer.alloc(1024 * 1024);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  const st = fs.statSync(file);
  return { sha256: h.digest('hex').toUpperCase(), mtime: st.mtime.toISOString(), size: st.size };
}

function ps(cmd) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/* ================= 检查 ================= */

// ① 交付物
const pdf = path.join(OUT, '技术文档-v0.2.pdf');
if (fs.existsSync(pdf)) {
  const pages = pdfPages(pdf);
  check('技术文档 PDF 存在且页数合理（6-14 页）', pages >= 6 && pages <= 14, pages + ' 页 / ' + Math.round(fs.statSync(pdf).size / 1024) + ' KB');
} else check('技术文档 PDF 存在', false, '缺 ' + pdf);

const pptx = path.join(OUT, '答辩PPT-v0.1.pptx');
if (fs.existsSync(pptx)) {
  try {
    const slides = zipEntries(pptx).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length;
    check('答辩 PPT 存在且 ≤15 页', slides > 0 && slides <= 15, slides + ' 页');
  } catch (e) { check('答辩 PPT 可解析', false, e.message); }
} else check('答辩 PPT 存在', false, '缺 ' + pptx);

const assets = ['弹窗-旧版-固定文案.png', '弹窗-新版-智能体判断.png', '对比图-三策略.png', '决策示例-三种状态.png'];
const missing = assets.filter((a) => !fs.existsSync(path.join(OUT, '素材', a)));
check('四张素材齐全', missing.length === 0, missing.length ? '缺 ' + missing.join(',') : assets.length + ' 张');

// 视频目前还没录：它是「未完成项」，不是「检查项」。写死成 ok 的检查等于没有检查。
const video = fs.existsSync(path.join(OUT, '演示视频.mp4')) || fs.existsSync(path.join(OUT, '03-演示视频.mp4'));
console.log('INFO 演示视频：' + (video ? '已放' : '尚未录制 —— 交之前必须补上'));

// ② 一致性自检
const cons = spawnSync(process.execPath, [path.join(__dirname, 'docs-consistency-check.js'),
  '--data=' + DATA, '--doc=' + path.join(OUT, '技术文档-v0.2.html'),
  '--pptx-text=' + path.join(DATA, '..', 'pptx-text.txt')], { encoding: 'utf8' });
const consLine = (cons.stdout || '').split('\n').filter((l) => l.startsWith('SUMMARY')).pop() || '(无输出)';
check('文档与 PPT 的数字与数据一致', cons.status === 0, consLine);

// ③ 代码包是否夹带个人数据
const ls = spawnSync('git', ['-C', REPO, 'ls-files'], { encoding: 'utf8' });
if (ls.status !== 0) check('git ls-files 可用', false, ls.stderr.slice(0, 80));
else {
  const files = (ls.stdout || '').split('\n').filter(Boolean);
  const bad = files.filter((f) => /\.(sqlite|db|log)$/i.test(f) || /^\.dsh-meow\//.test(f) || /^_probe-[^/]+\//.test(f) || /^_evidence\//.test(f) || /^shots\//.test(f));
  check('代码包不含库/日志/记忆/探针', bad.length === 0, bad.length ? bad.slice(0, 3).join(', ') + ' …共 ' + bad.length : files.length + ' 个文件全干净');
}

// ④ 真库与计划任务
try {
  const fp = dbFingerprint(REAL_DB);
  const baseFile = path.join(DATA, '..', 'real-db-baseline.json');
  if (fs.existsSync(baseFile)) {
    const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
    check('真库未被改动（哈希一致）', base.sha256 === fp.sha256, base.sha256.slice(0, 12) + ' vs ' + fp.sha256.slice(0, 12));
  } else {
    fs.writeFileSync(baseFile, JSON.stringify(fp, null, 2), 'utf8');
    check('真库基线已记录（下次起比对）', true, fp.sha256.slice(0, 12) + ' mtime=' + fp.mtime);
  }
} catch (e) { check('真库可读', false, e.message); }

const task = ps("(Get-ScheduledTask -TaskName 'WhaleGirl-*' | Where-Object { $_.TaskName -ne 'WhaleGirl-DB-Backup' } | Select-Object -ExpandProperty State) -join ','");
const states = task.out || '';
check('小督计划任务仍停用（DB-Backup 除外）', /Disabled/.test(states) && !/Ready|Running/.test(states.replace(/Disabled/g, '')), states || task.err.slice(0, 60));

// ④半、提交包（若给了 --submit）
const SUBMIT = argOf('submit', '');
if (SUBMIT) {
  const need = ['01-技术文档.pdf', '02-答辩PPT.pptx', '05-实验数据摘要.md', 'README-复现步骤.txt', path.join('04-代码', 'whalegirl-code.zip')];
  const lack = need.filter((f) => !fs.existsSync(path.join(SUBMIT, f)));
  check('提交包结构齐全', lack.length === 0, lack.length ? '缺 ' + lack.join(', ') : need.length + ' 项');
  const zip = path.join(SUBMIT, '04-代码', 'whalegirl-code.zip');
  if (fs.existsSync(zip)) {
    try {
      const names = zipEntries(zip);
      const dirty = names.filter((n) => /\.(sqlite|db|log)$/i.test(n) || /(^|\/)\.dsh-meow\//.test(n) || /(^|\/)_probe-[^/]+\//.test(n) || /(^|\/)_evidence\//.test(n) || /(^|\/)_work\//.test(n));
      check('提交包里的代码 zip 不含个人数据', dirty.length === 0, dirty.length ? dirty.slice(0, 3).join(', ') + ' …共 ' + dirty.length : names.length + ' 个条目全干净');
      check('代码 zip 里有关键模块', names.includes('decision-engine.js') && names.includes('mcp-server.js'), 'decision-engine.js / mcp-server.js');
    } catch (e) { check('提交包里的代码 zip 可解析', false, e.message); }
  }
  const vid = path.join(SUBMIT, '03-演示视频.mp4');
  console.log('INFO 提交包视频：' + (fs.existsSync(vid) ? '已放' : '尚未放入 —— 交之前必须补上'));
}

// ⑤ 残留进程
// ⚠️ 不能用「命令行含 WhaleGirl」一刀切：DSH 自己的进程和**本检查脚本**都会命中（实测误报 2 个）。
//    只认 electron/wscript/node 三类，且命令行必须指向 WhaleGirl.Web，并排除自己。
const proc = ps("Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('electron.exe','wscript.exe','node.exe') } | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.Name + '|' + $_.CommandLine }");
const leftovers = (proc.out || '').split('\n').map((l) => l.trim()).filter(Boolean)
  .map((l) => l.split('|'))
  .filter(([pid, , cmd]) => cmd && /WhaleGirl\.Web/i.test(cmd) && Number(pid) !== process.pid);
check('没有残留的小督进程', leftovers.length === 0, leftovers.length ? leftovers.map((x) => x[0] + ':' + x[1]).join(', ') : '0 个');

const failed = results.filter((r) => !r.ok);
const evidenceDir = path.join(REPO, '_evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, 'preflight.log'),
  ['# 提交前总检查 ' + new Date().toISOString(), ...results.map((r) => 'CHECK ' + (r.ok ? 'ok  ' : 'fail') + ' ' + r.name + (r.detail ? '  (' + r.detail + ')' : '')),
    'SUMMARY ' + (results.length - failed.length) + '/' + results.length].join('\n') + '\n', 'utf8');
console.log('SUMMARY ' + (results.length - failed.length) + '/' + results.length + (failed.length ? ' —— 还不能交' : ' —— 可以交'));
process.exit(failed.length ? 1 : 0);
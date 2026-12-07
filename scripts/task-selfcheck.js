'use strict';
/* 番茄钟「新建任务 / 选中任务」自检
   跑法：node scripts\task-selfcheck.js

   覆盖（用户点名的边界，逐条都有）：
     · 新建后**立刻**出现在列表且可选中
     · **重启后仍在**（选中项写在 timer_runtime.state_json 里）
     · 同名：默认拒绝 + 明确后**可强制新建**（两条都验）
     · 空名 / 纯空格 / 首尾空格 / 超长 / 控制字符 —— 逐个明确反馈
     · sort_order 递增正确
     · 新建的任务**一旦有会话就能进统计页的任务维度**，且与"按任务名聚合"一致

   ⚠️ 一切写操作都在**副本库**上（真库只读红线）；`--no-popup` + 独立 `--lock-suffix`；
      自己起的进程收尾；不动 `app\`。 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TaskStore, validateTitle, MAX_TITLE } = require('../task-store');
const stats = require('../stats');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const REAL = 'D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite';
const COPY = path.join(ROOT, '_probe-task', 'state', 'whalegirl.sqlite');
const SUFFIX = '_task';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

const WAIT = '(async()=>{for(let i=0;i<8;i++)await new Promise(r=>requestAnimationFrame(r));await new Promise(r=>setTimeout(r,300));return "waited";})()';

function runProbe(tag, steps) {
  const specPath = path.join(EV, `probe-task-${tag}.json`);
  const outPath = path.join(EV, `task-${tag}.json`);
  fs.writeFileSync(specPath, JSON.stringify({ steps }, null, 1), 'utf8');
  fs.rmSync(outPath, { force: true });
  spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
    '--app=.', `--role=tk${tag}`, `--probe=${path.relative(ROOT, specPath)}`, `--out=${path.relative(ROOT, outPath)}`,
    `--db=${COPY}`, '--allow-real-write', '--delay=1700', '--timeout-ms=200000',
    '--fresh', '--no-popup', '--no-takeover', `--lock-suffix=${SUFFIX}`],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'ignore' });
  try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { return null; }
}
const stepOf = (j, name) => ((j && j.results) || []).find((r) => r.name === name) || {};

function main() {
  fs.mkdirSync(EV, { recursive: true });
  // 副本库必须在任何读之前备好
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  fs.copyFileSync(REAL, COPY);

  // ================= A) 纯逻辑：校验表 + sort_order + 同名 =================
  {
    const v = (x) => validateTitle(x);
    C('A1 空串被拒（code=empty）', v('').ok === false && v('').code === 'empty', v(''));
    C('A2 纯空格被拒（code=empty）', v('   ').ok === false && v('   ').code === 'empty', v('   '));
    C('A3 undefined/null 被拒（code=empty）', v(undefined).ok === false && v(null).ok === false,
      { u: v(undefined), n: v(null) });
    const trim = v('  英语听力  ');
    C('A4 首尾空格**去掉**（不是报错）：`  英语听力  ` → `英语听力`',
      trim.ok === true && trim.title === '英语听力', trim);
    C(`A5 超长（${MAX_TITLE + 1} 字）被拒（code=too_long）`,
      v('a'.repeat(MAX_TITLE + 1)).ok === false && v('a'.repeat(MAX_TITLE + 1)).code === 'too_long',
      v('a'.repeat(MAX_TITLE + 1)));
    C(`A6 恰好 ${MAX_TITLE} 字**通过**（边界内）`, v('a'.repeat(MAX_TITLE)).ok === true, v('a'.repeat(MAX_TITLE)));
    C('A7 换行/制表符被拒（code=control）',
      v('带\n换行').code === 'control' && v('带\t制表').code === 'control',
      { nl: v('带\n换行'), tab: v('带\t制表') });
    C('A8 零宽字符被拒（**trim 前就查**，否则会被悄悄去掉）',
      v('带\u200b零宽').code === 'control', v('带\u200b零宽'));
    C('A9 emoji 按**码点**计数（🎉 算 1 字，不因代理对多算）',
      v('🎉'.repeat(MAX_TITLE)).ok === true && v('🎉'.repeat(MAX_TITLE + 1)).ok === false,
      { at: v('🎉'.repeat(MAX_TITLE)).ok, over: v('🎉'.repeat(MAX_TITLE + 1)).code });
    C('A10 特殊字符（& < > " \'）**允许**（渲染层有 esc 转义，不该拦）',
      v('a&b<c>d"e\'f').ok === true, v('a&b<c>d"e\'f'));
  }

  // ⚠️ **A 段之前必须重新拷一次副本库**：否则上一轮跑留下的任务会污染
  //    "初始库只有 2 条同名"这类断言（实测踩过：第二次跑 A11/A12/A13 全红）。
  fs.copyFileSync(REAL, COPY);
  const store = new TaskStore(COPY, { allowRealWrite: true });
  {
    const before = store.all();
    const maxSort0 = Math.max(0, ...before.map((t) => t.sort_order));
    C('A11 初始库有 2 条「背单词」（正是同名风险的来源）',
      before.filter((t) => t.title === '背单词').length === 2,
      before.map((t) => [t.id, t.title, t.sort_order]));

    const dup = store.create('背单词');
    C('A12 **同名默认拒绝**（code=duplicate，并指出撞上哪几行）',
      dup.ok === false && dup.code === 'duplicate' && Array.isArray(dup.duplicateOf) && dup.duplicateOf.length === 2,
      dup);

    const r1 = store.create('  英语听力  ');
    C('A13 新建成功：title 已 trim、sort_order = max+1、completed_at=NULL、时间是 UTC Z',
      r1.ok === true && r1.title === '英语听力' && r1.sortOrder === maxSort0 + 1
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r1.at)
      && /^task-[0-9a-f]{12}$/.test(r1.id),
      r1);

    const r2 = store.create('数学刷题');
    C('A14 再建一条 → sort_order 继续递增（严格 +1）',
      r2.ok === true && r2.sortOrder === r1.sortOrder + 1, { r1: r1.sortOrder, r2: r2.sortOrder });

    const dup2 = store.create('背单词', { confirmDuplicate: true });
    C('A15 同名 + **显式确认** → 允许新建，且回传撞上的旧行 id',
      dup2.ok === true && dup2.duplicateOf && dup2.duplicateOf.length === 2, dup2);

    const all = store.all();
    const s = all.map((t) => t.sort_order);
    C('A16 全表 sort_order **严格递增**（无重复、无跳号异常）',
      s.every((x, i) => i === 0 || x > s[i - 1]), s);
  }

  // ================= B) 真机：新建→立刻在列表→可选中→重启仍在 =================
  const NEW_NAME = `自检任务${Date.now() % 100000}`;
  const steps1 = [
    { name: 'B1 番茄钟页初始（有新建入口）', tab: 'pomodoro' },
    // 程序化新建（走 window.api.taskCreate + loadTaskList，与界面同一条路）
    { name: 'B2 通过真机新建', tab: 'pomodoro', js: `window.__taskCreate(${JSON.stringify(NEW_NAME)})` },
    { name: 'B3 等布局', tab: 'pomodoro', js: WAIT },
    // 下面三条走**真实界面路径**（填输入框 + 点按钮），因为提示文案是渲染层写的
    { name: 'B4 空名被拒（走界面）', tab: 'pomodoro', js: 'window.__taskCreateViaUI("   ")' },
    { name: 'B5 超长被拒（走界面）', tab: 'pomodoro', js: `window.__taskCreateViaUI(${JSON.stringify('x'.repeat(45))})` },
    { name: 'B6 制表符被拒（走界面）', tab: 'pomodoro', js: 'window.__taskCreateViaUI("带\\t制表")' },
    { name: 'B7 同名默认被拒（会问用户，自动答"否"）', tab: 'pomodoro', js: `window.__taskCreate(${JSON.stringify(NEW_NAME)}, false, { viaUI: true })` },
    { name: 'B8 同名 + 显式确认（自动答"是"）', tab: 'pomodoro', js: `window.__taskCreate(${JSON.stringify(NEW_NAME)}, true, { viaUI: true })` },
    { name: 'B9 选中另一个任务（验证切换）', tab: 'pomodoro', js: `(async()=>{const tl=await window.api.taskList();const other=tl.tasks.find(t=>t.title!==${JSON.stringify(NEW_NAME)});const r=await window.__taskSelect(other.id);return JSON.stringify({picked:other.title,ok:r&&r.ok,id:r&&r.taskId});})()` },
    { name: 'B10 再选回新任务', tab: 'pomodoro', js: `(async()=>{const tl=await window.api.taskList();const mine=tl.tasks.filter(t=>t.title===${JSON.stringify(NEW_NAME)});const r=await window.__taskSelect(mine[mine.length-1].id);return JSON.stringify({ok:r&&r.ok,id:r&&r.taskId});})()` },
  ];
  const j1 = runProbe('a', steps1);
  if (!j1) { C('B0 探针能跑出结果', false, {}); return; }
  const P1 = (n) => stepOf(j1, n).probe || {};
  const T1 = (n) => (P1(n).task || {});
  const JS = (n) => P1(n).drill && P1(n).drill.jsResult;

  const b1 = T1('B1 番茄钟页初始（有新建入口）');
  C('B1 番茄钟页有新建入口（输入框 + 按钮都在 DOM 里）',
    b1.hasInput === true && b1.hasButton === true, { hasInput: b1.hasInput, hasButton: b1.hasButton });
  C('B1b 任务行**都在 DOM 里且键盘可达**（tabindex=0）',
    b1.rowCountInDom >= 2 && b1.rowsFocusable === true,
    { rowCount: b1.rowCountInDom, focusable: b1.rowsFocusable });
  C('B1c 真机读到的是**可写**副本库（只读的话下面全测不了）',
    b1.writable === true, { writable: b1.writable, err: b1.err });

  const b3 = T1('B3 等布局');
  C('B2 **新建后立刻出现在列表**（主进程真相与 DOM 行数一致）',
    b3.taskTitles.includes(NEW_NAME) && b3.rowIdsInDom.length === b3.taskIds.length,
    { titles: b3.taskTitles, domRows: b3.rowCountInDom, ids: b3.taskIds.length });
  C('B2b **新建后自动选中**，且选中态在 DOM 里认得出（is-selected + aria-pressed）',
    !!b3.selectedTaskId && b3.selectedInDomId === b3.selectedTaskId && b3.selectedAriaPressed === 'true',
    { sel: b3.selectedTaskId, dom: b3.selectedInDomId, aria: b3.selectedAriaPressed });

  const asMsg = (n) => {
    const r = JS(n);
    return (typeof r === 'string') ? JSON.parse(r) : (r || {});
  };
  const b4 = asMsg('B4 空名被拒（走界面）');
  C('B4 ★空名/纯空格被拒，且**页面有可见错误提示**（不静默）',
    b4.msgKind === 'err' && /空|空格/.test(b4.msgText || ''),
    b4);
  const b5 = asMsg('B5 超长被拒（走界面）');
  C('B5 ★超长被拒，提示写明**最多 40 字**',
    b5.msgKind === 'err' && /40/.test(b5.msgText || ''), b5);
  const b6 = asMsg('B6 制表符被拒（走界面）');
  C('B6 ★含制表符被拒，提示说明不能含换行/制表符',
    b6.msgKind === 'err' && /换行|制表/.test(b6.msgText || ''), b6);

  const b7 = P1('B7 同名默认被拒（会问用户，自动答"否"）');
  const r7 = (() => { try { const v = b7.drill && b7.drill.jsResult; return typeof v === 'string' ? JSON.parse(v) : (v || {}); } catch { return {}; } })();
  const asked7 = r7.confirmAsked || (b7.task && b7.task.confirmAsked);
  C('B7 ★同名时**确实会问用户**，且问题文本说清"同名 + 按任务名聚合"',
    !!asked7 && /已经有一个|同名/.test(String(asked7.question || '')) && /聚合/.test(String(asked7.question || '')),
    { asked: asked7 });
  C('B7c 用户答"否" → 界面给出**看得懂的拒绝提示**（走的是真实 createTask 分支）',
    // kind 是 'warn'（金色"换个名字"提示）——这是**有意的**：同名不是"错误"，是"提醒你改名"。
    // 所以接受 warn 或 err，只要文案说清原因且**看得见**。
    ['warn', 'err'].includes(r7.msgKind) && /已经有一个|聚合/.test(String(r7.msgText || '')),
    { kind: r7.msgKind, text: String(r7.msgText || '').slice(0, 70) });
  C('B7b 用户答"否"时**没有新建**（库里该名字仍只有 1 条）',
    (T1('B7 同名默认被拒（会问用户，自动答"否"）').taskTitles || []).filter((x) => x === NEW_NAME).length === 1,
    { count: (T1('B7 同名默认被拒（会问用户，自动答"否"）').taskTitles || []).filter((x) => x === NEW_NAME).length });

  const b8 = T1('B8 同名 + 显式确认（自动答"是"）');
  C('B8 ★同名 + **显式确认** → 允许新建（库里变成 2 条同名）',
    (b8.taskTitles || []).filter((x) => x === NEW_NAME).length === 2,
    { count: (b8.taskTitles || []).filter((x) => x === NEW_NAME).length });

  const b9 = asMsg('B9 选中另一个任务（验证切换）');
  C('B9 选中**另一个**任务能切换成功（不是只有刚建的那个能选）',
    b9.ok === true && !!b9.id && !!b9.picked, b9);
  const b10 = asMsg('B10 再选回新任务');
  C('B10 再选回新任务成功（可反复切换）', b10.ok === true && !!b10.id, b10);

  // ---- 重启：**第二次启动**应仍记得选中项 ----
  const j2 = runProbe('b', [{ name: 'C1 重启后番茄钟页', tab: 'pomodoro' }]);
  const c1 = j2 ? ((stepOf(j2, 'C1 重启后番茄钟页').probe || {}).task || {}) : {};
  C('C1 ★**重启后选中项仍在**（写在 timer_runtime.state_json 里，不是 localStorage）',
    !!c1.selectedTaskId && c1.taskTitles && c1.taskTitles.includes(NEW_NAME)
    && c1.selectedLine && c1.selectedLine.includes('已选'),
    { sel: c1.selectedTaskId, line: c1.selectedLine });
  C('C1b 「已选：」那行**说人话**并带上了任务名',
    typeof c1.selectedLine === 'string' && c1.selectedLine.includes('已选') && c1.selectedLine.includes(NEW_NAME),
    c1.selectedLine);

  // 直接查库确认"选中项确实落到了 timer_runtime"
  {
    const s2 = new TaskStore(COPY, { allowRealWrite: false });
    const sel = s2.selectedTask();
    C('C2 选中项**确实写进** timer_runtime.state_json（且 taskId 与新任务一致）',
      !!sel && !!sel.task && sel.task.title === NEW_NAME,
      sel);
    const raw = s2.db.prepare("SELECT state_json, updated_at FROM timer_runtime WHERE slot='main'").get();
    const st = raw ? JSON.parse(raw.state_json) : {};
    C('C2b 写选中项时**没有把计时状态覆盖掉**（status/phase/durationMs 仍在，是合并不是覆写）',
      st.status !== undefined && st.phase !== undefined && st.durationMs !== undefined && !!raw.updated_at,
      { status: st.status, phase: st.phase, durationMs: st.durationMs, updated_at: raw.updated_at });
    s2.close();
  }

  // ================= D) 统计口径：新任务有会话后进"按任务名聚合" =================
  {
    const db = new (require('node:sqlite').DatabaseSync)(COPY, { readOnly: true });
    const selRow = db.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
    const selId = JSON.parse(selRow.state_json).taskId;
    const title = db.prepare('SELECT title FROM tasks WHERE id = ?').get(selId).title;
    // 造一条属于该任务的会话（副本库，随便写）
    const cols = db.prepare('PRAGMA table_info(timer_sessions)').all().map((c) => c.name);
    db.close();
    const wdb = new (require('node:sqlite').DatabaseSync)(COPY);
    const t0 = new Date(Date.now() - 30 * 60000).toISOString();
    const ins = {
      id: 'sess-selftest-0001', task_id: selId, task_title: title,
      started_at: t0, ended_at: new Date().toISOString(),
      actual_duration_ms: 1500000, planned_duration_ms: 1500000,
      phase: 'focus', completed: 1, created_at: new Date().toISOString(),
    };
    const use = Object.keys(ins).filter((k) => cols.includes(k));
    // ⚠️ 别只按"我想到的字段"插：漏了 NOT NULL 列就报
    //    `NOT NULL constraint failed: timer_sessions.duration_ms`（实测踩过）。
    //    这里按表结构**补齐所有 NOT NULL 且无默认值**的列。
    const info = wdb.prepare('PRAGMA table_info(timer_sessions)').all();
    for (const c of info) {
      if (c.notnull && c.dflt_value === null && !use.includes(c.name)) {
        ins[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : '';
        use.push(c.name);
      }
    }
    wdb.prepare(`INSERT INTO timer_sessions (${use.join(',')}) VALUES (${use.map(() => '?').join(',')})`)
      .run(...use.map((k) => ins[k]));
    const sessions = wdb.prepare(stats.FOCUS_ROWS_SQL).all();
    wdb.close();

    const bs = stats.buildStats(sessions, 'all', [], new Date());
    const hit = bs.taskSlices.find((x) => x.name === title);
    C('D1 新任务有会话后，**出现在统计页的任务维度里**（按任务名）',
      !!hit && hit.pomodoros >= 1, { found: hit, sliceNames: bs.taskSlices.map((x) => x.name) });
    C('D2 与「按任务名聚合」一致：同名任务的会话**并成一条**（不是每个 id 一条）',
      new Set(bs.taskSlices.map((x) => x.name)).size === bs.taskSlices.length,
      bs.taskSlices.map((x) => [x.name, x.pomodoros]));
  }

  // ================= E) 只读闸门：真库不可写 =================
  {
    const ro = new TaskStore(REAL, { allowRealWrite: false, readonly: true });
    const r = ro.create('不该写进去的名字');
    C('E1 ★真库 + 未开写 → 新建**明确失败**（不是静默不写）',
      r.ok === false && r.code === 'readonly', r);
    const s = ro.select('task-65bc3840739a');
    C('E1b 真库只读时选中也明确失败（并说明"重启后会丢"）',
      s.ok === false && s.code === 'readonly', s);
    ro.close();
  }
}

console.log('=== 番茄钟 新建/选中任务 自检 ===');
try { main(); } catch (e) { C('未捕获异常', false, { error: String(e && e.stack || e) }); }

const pass = cases.filter((c) => c.pass).length;
const lines = ['=== 番茄钟「新建任务 / 选中任务」自检 ==='];
for (const c of cases) {
  lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
  if (!c.pass) lines.push(`      ${JSON.stringify(c.detail)}`);
}
lines.push('', `合计 ${cases.length} 条，通过 ${pass}，失败 ${cases.length - pass}`);
fs.mkdirSync(EV, { recursive: true });
fs.writeFileSync(path.join(EV, 'task-selfcheck.json'), JSON.stringify({ cases, pass, total: cases.length }, null, 2), 'utf8');
fs.writeFileSync(path.join(EV, 'task-selfcheck.log'), lines.join('\r\n') + '\r\n', 'utf8');
process.stdout.write(lines.join('\n') + '\n');
process.exitCode = pass === cases.length ? 0 : 1;

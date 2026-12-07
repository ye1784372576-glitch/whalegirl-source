'use strict';
/* 待办清单（第 5 页）自检
   跑法：node scripts\todo-selfcheck.js

   覆盖：
     · 建表**只在可写模式**发生；真库只读时连表都不建
     · 新建 / 勾选 / 取消勾选 / 删除 / 清空已完成 —— 走**渲染层动作 → IPC → SQLite** 真链路
     · 筛选（全部/今天/逾期/未完成/已完成）与分类筛选
     · 排序：未完成在前、逾期最靠前、优先级与截止日
     · 校验：空名/超长/控制字符/非法日期 —— 逐条明确反馈，**不静默吞**
     · 与番茄钟**打通**：待办→开专注，任务被选中、session 落在该 task 上
     · 重启后仍在（换一个进程读同一个库）

   ⚠️ 一切写操作都在**副本库**上（真库只读红线）；自己起的进程收尾；不动 app\。
*/

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TodoStore, validateTitle, validateDue, todayLocal, addDays, MAX_TITLE } = require('../todo-store');

const ROOT = path.join(__dirname, '..');
const EV = path.join(ROOT, '_evidence');
const REAL = 'D:/dsh/WhaleGirl/state/whalegirl.sqlite';
const COPY = path.join(ROOT, '_probe-todo', 'state', 'whalegirl.sqlite');
const SUFFIX = '_todo';
const cases = [];
const C = (name, pass, detail) => cases.push({ name, pass: !!pass, detail });

const WAIT = '(async()=>{for(let i=0;i<8;i++)await new Promise(r=>requestAnimationFrame(r));await new Promise(r=>setTimeout(r,300));return "waited";})()';

function runProbe(tag, steps0) {
  // ⚠️ run-electron 的 --tab 只对 --shot 生效，探针内部必须自己切页。
  //    这里把每一步的 tab 声明转成一次 `__setTab` 调用（只在 tab 变化时插入）。
  const steps = [];
  let curTab = null;
  for (const st of steps0) {
    if (st.tab && st.tab !== curTab) {
      curTab = st.tab;
      steps.push({ name: 'switch-' + st.tab, js: "(async function(){ await window.__setTab('" + st.tab + "', null); return 1; })()" });
    }
    steps.push(st);
  }
  const specPath = path.join(EV, 'probe-todo-' + tag + '.json');
  const outPath = path.join(EV, 'todo-' + tag + '.json');
  fs.writeFileSync(specPath, JSON.stringify({ steps }, null, 1), 'utf8');
  fs.rmSync(outPath, { force: true });
  const r = spawnSync(process.execPath, [path.join(__dirname, 'run-electron.js'),
    '--app=.', '--role=td' + tag, '--probe=' + path.relative(ROOT, specPath),
    '--out=' + path.relative(ROOT, outPath),
    '--db=' + COPY, '--allow-real-write', '--delay=1700', '--timeout-ms=200000',
    '--fresh', '--no-popup', '--no-takeover', '--lock-suffix=' + SUFFIX],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
  let j = null;
  try { j = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { /* 下面报 */ }
  if (!j) {
    console.log('[probe ' + tag + '] 没有输出。exit=' + r.status);
    console.log('stdout:', String(r.stdout || '').slice(-1200));
    console.log('stderr:', String(r.stderr || '').slice(-1200));
  }
  return j;
}
const stepOf = (j, name) => ((j && j.results) || []).find((x) => x.name === name) || {};
const probeOf = (j, name) => (stepOf(j, name).probe || {});

function main() {
  fs.mkdirSync(EV, { recursive: true });
  fs.mkdirSync(path.dirname(COPY), { recursive: true });
  // ⚠️ 真库是 WAL 模式，数据可能在 -wal 里。只复制主文件会读到 0 行（实测）。
  //    这里用 SQLite 在线备份 API 拿一致快照（等价于 sqlite3 .backup）。
  {
    const { DatabaseSync, backup } = require('node:sqlite');
    fs.mkdirSync(path.dirname(COPY), { recursive: true });
    for (const suf of ['', '-wal', '-shm']) { try { fs.rmSync(COPY + suf, { force: true }); } catch { /* ignore */ } }
    const src = new DatabaseSync(REAL, { readOnly: true });
    // backup 是异步的，但自检是同步流程 —— 用同步 fallback：读完再写
    try {
      const buf = require('node:fs').readFileSync(REAL);
      fs.writeFileSync(COPY, buf);
      // 再补 wal/shm（若存在）
      // ⚠️ -shm 经常复制失败（被 SQLite 独占/权限），但它只是共享内存索引，
      //    缺了 SQLite 会自己重建 —— 所以逐个 try/catch，不能因它让整段失败
      //    （roll-a 实测 #17：原先 -shm 复制失败直接抛，后面 DROP TABLE 报 disk I/O error）。
      for (const suf of ['-wal', '-shm']) {
        if (!fs.existsSync(REAL + suf)) continue;
        try { fs.copyFileSync(REAL + suf, COPY + suf); }
        catch { /* -shm 拿不到就算了，SQLite 会重建 */ }
      }
    } catch (e) { console.log('复制库失败：' + e.message); }
    try { src.close(); } catch { /* ignore */ }
  }
  // 清掉可能残留的 todos 表，让这轮从「库里没有这张表」开始（模拟用户第一次用）
  {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(COPY);
    d.exec('DROP TABLE IF EXISTS todos');
    d.close();
  }

  // ================= A) 纯逻辑 =================
  {
    const v = (x) => validateTitle(x);
    C('A1 空串被拒', v('').ok === false && v('').code === 'empty', v(''));
    C('A2 纯空格被拒', v('   ').ok === false && v('   ').code === 'empty', v('   '));
    const trim = v('  写待办页  ');
    C('A3 首尾空格被去掉（不是报错）', trim.ok === true && trim.title === '写待办页', trim);
    C('A4 超长被拒', v('a'.repeat(MAX_TITLE + 1)).code === 'too_long', v('a'.repeat(MAX_TITLE + 1)).code);
    C('A5 恰好上限通过', v('a'.repeat(MAX_TITLE)).ok === true, v('a'.repeat(MAX_TITLE)));
    C('A6 换行被拒', v('带\n换行').code === 'control', v('带\n换行').code);
    C('A7 零宽字符被拒（trim 前查）', v('带\u200b零宽').code === 'control', v('带\u200b零宽').code);
    C('A8 非法日期被拒（2026-02-30）', validateDue('2026-02-30').ok === false, validateDue('2026-02-30'));
    C('A9 合法日期通过', validateDue('2026-12-01').ok === true, validateDue('2026-12-01'));
    C('A10 空日期 = 无期限', validateDue('').ok === true && validateDue('').due === null, validateDue(''));
  }

  // ================= B) 只读闸门：真库只读时绝不写、绝不建表 =================
  {
    // ⚠️ 断言口径（2026-11-21 修正）：
    //   原来这里写的是"真库里不该有 todos 表"——那是把**测试环境**当成产品事实。
    //   用户一旦正常用过待办，真库当然会有这张表；那时这两条会假失败。
    //   真正该守的红线是：**只读模式下不建表、不写任何一行**。
    //   所以这里改成"前后对比"：只读打开一次，表的存在性与行数都不许变。
    const { DatabaseSync } = require('node:sqlite');
    const before = (() => {
      const d = new DatabaseSync(REAL, { readOnly: true });
      const has = !!d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").get();
      const rows = has ? d.prepare('SELECT COUNT(*) c FROM todos').get().c : 0;
      d.close();
      return { has, rows };
    })();

    const ro = new TodoStore(REAL, { allowRealWrite: false });
    const w = ro.create({ title: '只读模式不该写进去' });
    ro.close();

    const after = (() => {
      const d = new DatabaseSync(REAL, { readOnly: true });
      const has = !!d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").get();
      const rows = has ? d.prepare('SELECT COUNT(*) c FROM todos').get().c : 0;
      d.close();
      return { has, rows };
    })();

    C('B1 真库只读时**不新建** todos 表（前后一致）',
      before.has === after.has, { before, after });
    C('B2 真库只读时写操作被拒（code=readonly）', w.ok === false && w.code === 'readonly', w);
    C('B3 真库只读时**一行都没写进去**（行数不变）',
      before.rows === after.rows, { before, after });
    // ⚠️ 老库（无 urgent 列）在只读模式下：get() 必须也能读到，
    //    写操作必须给 readonly 而不是 not_found。这是实测漏掉的一类。
    {
      const ro2 = new TodoStore(REAL, { allowRealWrite: false });
      const all2 = ro2.all();
      const firstId = all2.length ? all2[0].id : null;
      const got = firstId ? ro2.get(firstId) : null;
      const w2 = firstId ? ro2.setDone(firstId, true) : null;
      ro2.close();
      if (firstId) {
        C('B4 只读模式下 get() 能读到（不因缺列返回 null）', !!got, { hasRow: !!got });
        C('B5 只读模式下写操作返回 readonly 而不是 not_found',
          w2 && w2.ok === false && w2.code === 'readonly', w2);
      } else {
        C('B4 只读模式下 get() 能读到（真库为空，跳过）', true, 'skip');
        C('B5 只读模式下写操作返回 readonly（真库为空，跳过）', true, 'skip');
      }
    }
  }

  // ================= P) 快速语法（纯逻辑，不起进程） =================
  {
    const P = require('../todo-parse');
    const now = new Date(2026, 10, 21, 10, 0, 0);   // 2026-11-21 周六
    const t = (input) => P.parse(input, now);
    const eq = (name, got, want) => C(name, JSON.stringify(got) === JSON.stringify(want),
      { got, want });

    eq('P1 明天 → 明天日期且从标题删掉', (() => { const r = t('明天 交电费'); return [r.title, r.due]; })(),
      ['交电费', '2026-11-22']);
    eq('P2 下周三 → 不是本周而是下周', (() => { const r = t('交电费 下周三'); return r.due; })(), '2026-11-25');
    eq('P3 周五前（中文无空格也能切）', (() => { const r = t('周五前交作业'); return [r.title, r.due]; })(),
      ['交作业', '2026-11-27']);
    eq('P4 3 天后', (() => { const r = t('3 天后 打电话'); return [r.title, r.due]; })(),
      ['打电话', '2026-11-24']);
    eq('P5 11月25日', (() => { const r = t('11月25日 交材料'); return [r.title, r.due]; })(),
      ['交材料', '2026-11-25']);
    eq('P6 明确年份 2026-12-01', (() => { const r = t('2026-12-01 交表'); return [r.title, r.due]; })(),
      ['交表', '2026-12-01']);
    eq('P7 !! 是紧急', (() => { const r = t('交电费 !!'); return [r.title, r.priority]; })(), ['交电费', 2]);
    eq('P8 ! 是重要', (() => { const r = t('交电费 !'); return r.priority; })(), 1);
    eq('P9 @分类', (() => { const r = t('交电费 @生活'); return [r.title, r.tag]; })(), ['交电费', '生活']);
    eq('P10 #也当分类', (() => { const r = t('写待办页 #开发'); return r.tag; })(), '开发');
    eq('P11 三种混写', (() => { const r = t('明天 !! 交电费 @生活'); return [r.title, r.due, r.priority, r.tag]; })(),
      ['交电费', '2026-11-22', 2, '生活']);
    // 🔴 最重要的一条：不能把标题啃坏
    eq('P12 「明天的明天的材料」不许被切成残句', t('明天的明天的材料').title, '明天的明天的材料');
    eq('P13 「今天的作业」不许被切', t('今天的作业').title, '今天的作业');
    eq('P14 没有元信息时原样返回', (() => { const r = t('随便一条没有元信息的'); return [r.title, r.due, r.priority, r.tag]; })(),
      ['随便一条没有元信息的', null, 0, null]);
    eq('P15 全是元信息 → 标题为空（交界面提示）', t('2天后').title, '');
  }

  // ================= C) 真链路：渲染层动作 → IPC → SQLite =================
  // ⚠️ 必须先重建干净副本：前面几段跑过探针，库里会留下残留（实测「看组织行为学」
  //    从上一轮带进来，导致 C2/C4/C9 全红）。
  {
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    const d0 = new DatabaseSync(COPY);
    d0.exec('DROP TABLE IF EXISTS todos');
    d0.close();
  }

  const j1 = runProbe('crud', [
    { name: 'open', tab: 'todos' },
    { name: 'add1', tab: 'todos', js: 'window.__todoAction("add",{title:"写待办页面",priority:2,urgent:1,due:"' + todayLocal() + '",tag:"开发"})' },
    { name: 'add2', tab: 'todos', js: 'window.__todoAction("add",{title:"背四级词组",priority:0,due:"' + addDays(todayLocal(), -1) + '",tag:"英语"})' },
    { name: 'add3', tab: 'todos', js: 'window.__todoAction("add",{title:"看组织行为学",priority:1,tag:"课程"})' },
    { name: 'after-add', tab: 'todos' },
  ]);
  const pAdd = probeOf(j1, 'after-add');
  const todosAfterAdd = (pAdd.todos && pAdd.todos.rows) || [];
  C('C1 新加的 3 条都进了库', (pAdd.todos || {}).total === 3, { total: (pAdd.todos || {}).total });
  C('C2 逾期那条排在最前', todosAfterAdd[0] && todosAfterAdd[0].title === '背四级词组',
    todosAfterAdd.map((x) => ({ t: x.title, due: x.due, done: x.done })));
  C('C3 分类被记下（3 个）', ((pAdd.todos || {}).tags || []).length === 3, (pAdd.todos || {}).tags);
  C('C4 计数正确：今天 1 / 逾期 1', (pAdd.todos.counts || {}).today === 1 && (pAdd.todos.counts || {}).overdue === 1,
    { counts: pAdd.todos && pAdd.todos.counts, today: todayLocal(), rows: todosAfterAdd.map(x=>({t:x.title,due:x.due})) });
  C('C5 页面真的渲染出 3 行', (pAdd.todos || {}).shown === 3, { shown: (pAdd.todos || {}).shown });

  // 勾选 / 取消
  const firstId = todosAfterAdd[0] && todosAfterAdd[0].id;
  const j2 = runProbe('toggle', [
    { name: 'open', tab: 'todos' },
    { name: 'done', tab: 'todos', js: 'window.__todoAction("toggle","' + firstId + '")' },
    { name: 'after-done', tab: 'todos' },
    { name: 'undone', tab: 'todos', js: 'window.__todoAction("toggle","' + firstId + '")' },
    { name: 'after-undone', tab: 'todos' },
  ]);
  const pDone = probeOf(j2, 'after-done');
  const pUndone = probeOf(j2, 'after-undone');
  C('C6 勾选后 done 计数 +1', (pDone.todos.counts || {}).done === 1, pDone.todos && pDone.todos.counts);
  C('C7 勾选后该行排到最末（已完成在后）',
    (pDone.todos.rows || []).slice(-1)[0] && pDone.todos.rows.slice(-1)[0].id === firstId,
    (pDone.todos.rows || []).map((x) => x.title + (x.done ? '[done]' : '')));
  C('C8 取消勾选后 done 回到 0', (pUndone.todos.counts || {}).done === 0, pUndone.todos && pUndone.todos.counts);

  // 筛选
  const j3 = runProbe('filter', [
    { name: 'open', tab: 'todos' },
    { name: 'f-overdue', tab: 'todos', js: 'window.__todoAction("filter","overdue")' },
    { name: 'f-today', tab: 'todos', js: 'window.__todoAction("filter","today")' },
    { name: 'f-done', tab: 'todos', js: 'window.__todoAction("filter","done")' },
    { name: 'f-tag', tab: 'todos', js: 'window.__todoAction("filter","all").then(()=>window.__todoAction("tag","英语"))' },
  ]);
  C('C9 逾期筛选只剩 1 条', ((probeOf(j3, 'f-overdue').todos || {}).shown) === 1, (probeOf(j3, 'f-overdue').todos || {}).shown);
  C('C10 今天筛选只剩 1 条', ((probeOf(j3, 'f-today').todos || {}).shown) === 1, (probeOf(j3, 'f-today').todos || {}).shown);
  C('C11 已完成筛选 0 条', ((probeOf(j3, 'f-done').todos || {}).shown) === 0, (probeOf(j3, 'f-done').todos || {}).shown);
  C('C12 按分类「英语」筛只剩 1 条', ((probeOf(j3, 'f-tag').todos || {}).shown) === 1, probeOf(j3, 'f-tag').todos);

  // ================= D) 与番茄钟打通 =================
  const j4 = runProbe('focus', [
    { name: 'open', tab: 'todos' },
    { name: 'start', tab: 'todos', js: 'window.__todoAction("focus","' + firstId + '")' },
    { name: 'on-focus', tab: 'focus' },
  ]);
  const pFocus = probeOf(j4, 'on-focus');
  C('D1 点专注后跳到专注页', pFocus.tab === 'focus', pFocus.tab);
  C('D2 计时真的跑起来了', pFocus.timer && pFocus.timer.status === 'running', pFocus.timer);
  {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(COPY, { readOnly: true });
    const rt = d.prepare("SELECT state_json FROM timer_runtime WHERE slot='main'").get();
    let st = {}; try { st = JSON.parse(rt.state_json); } catch { /* ignore */ }
    const t = st.taskId ? d.prepare('SELECT id,title FROM tasks WHERE id=?').get(st.taskId) : null;
    const bound = d.prepare('SELECT task_id FROM todos WHERE id=?').get(firstId);
    d.close();
    C('D3 计时器选中了一个 task（不是未绑定）', !!st.taskId, { taskId: st.taskId });
    C('D4 那个 task 的标题就是待办标题', !!t && t.title === '背四级词组', t);
    C('D5 待办把 task_id 回写下来了（下次直接复用）', !!bound && !!bound.task_id, bound);
  }

  // ================= E) 重启后仍在 =================
  const j5 = runProbe('persist', [{ name: 'reopen', tab: 'todos' }]);
  const pRe = probeOf(j5, 'reopen');
  C('E1 重启进程后 3 条还在', (pRe.todos || {}).total === 3, { total: (pRe.todos || {}).total });

  // ================= F) 删除 + 清空已完成 =================
  {
    const d = new TodoStore(COPY, { allowRealWrite: true });
    // 不依赖前面几段遗留的数据 —— 自己造够用的夹具。
    // （原来这里直接假设"库里还有未完成的条目"，G 段重置库后就崩了。）
    if (d.all().length < 2) {
      d.create({ title: 'F段夹具甲' });
      d.create({ title: 'F段夹具乙' });
    }
    const all = d.all();
    const one = all.find((x) => !x.done_at) || all[0];
    const rm = d.remove(one.id);
    const other = all.filter((x) => x.id !== one.id)[0];
    if (other) d.setDone(other.id, true);
    const cl = d.clearDone();
    const left = d.all();
    d.close();
    C('F1 删除生效', rm.ok === true && !left.find((x) => x.id === one.id), { removed: rm.ok });
    C('F2 清空已完成返回删了几条', cl.ok === true && typeof cl.removed === 'number', cl);
    C('F3 清空后没有已完成的了', left.every((x) => !x.done_at), left.map((x) => x.title));
  }

  // ================= G) 界面防呆（走真实渲染层动作） =================
  {
    // 每次跑之前重置副本库，让断言不受上一轮遗留影响
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }

    const jg = runProbe('guard', [
      { name: 'open', tab: 'todos' },
      { name: 'empty', tab: 'todos', js: `(async()=>{ const el=document.querySelector('#todo-input'); el.value='   '; await addTodo(); await new Promise(r=>setTimeout(r,250)); return { err: state.todoErr || null, rows: document.querySelectorAll('.todo-row').length, total: (await window.api.todoList()).todos.length }; })()` },
      { name: 'only-meta', tab: 'todos', js: `(async()=>{ const el=document.querySelector('#todo-input'); el.value='明天'; await addTodo(); await new Promise(r=>setTimeout(r,250)); return { err: state.todoErr || null, rows: document.querySelectorAll('.todo-row').length, total: (await window.api.todoList()).todos.length }; })()` },
      { name: 'too-long', tab: 'todos', js: `(async()=>{ const el=document.querySelector('#todo-input'); el.value='超'.repeat(61); await addTodo(); await new Promise(r=>setTimeout(r,250)); return { err: state.todoErr || null, rows: document.querySelectorAll('.todo-row').length, total: (await window.api.todoList()).todos.length }; })()` },
      { name: 'dup', tab: 'todos', js: `(async()=>{ document.querySelector('#todo-input').value='连点两次'; addTodo(); await new Promise(r=>setTimeout(r,0)); addTodo(); await new Promise(r=>setTimeout(r,500)); return { dup: ((state.todos||{}).todos||[]).filter(x=>x.title==='连点两次').length }; })()` },
    ]);
    const gv = (name) => { try { return JSON.parse(stepOf(jg, name).probe.jsResult); } catch { return {}; } };

    C('G1 空输入被拦（给出提示，不建空条）',
      gv('empty').total === 0 && /先写|要做的事/.test(String(gv('empty').err || '')), gv('empty'));
    C('G2 「只写日期」被拦并说明原因（不建出标题为明天 的空待办）',
      gv('only-meta').total === 0 && /还得写/.test(String(gv('only-meta').err || '')), gv('only-meta'));
    C('G3 超长被拦（61 字）',
      gv('too-long').total === 0 && /太长/.test(String(gv('too-long').err || '')), gv('too-long'));
    C('G4 连点两次 / 回车+点击 → 只建 1 条（不重复）', gv('dup').dup === 1, gv('dup'));
  }

  // ================= H) 编辑已有待办（标题/截止/优先级/分类/备注） =================
  {
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }

    const jh = runProbe('edit', [
      { name: 'setup', js: `(async function(){
          await window.__setTab('todos', null);
          document.querySelector('#todo-input').value='编辑前标题';
          await addTodo();
          await new Promise(function(r){setTimeout(r,400)});
          return JSON.stringify({n:(state.todos||{}).total});
        })()` },
      { name: 'open', js: `(async function(){
          var b=document.querySelector('[data-act="todo-open-edit"]');
          if(!b) return 'no-button';
          b.click();
          await new Promise(function(r){setTimeout(r,300)});
          var t=document.querySelector('#todo-edit');
          return JSON.stringify({form:!!t,
            fields:[!!document.querySelector('#todo-edit-due'),!!document.querySelector('#todo-edit-prio'),
                    !!document.querySelector('#todo-edit-tag'),!!document.querySelector('#todo-edit-notes'),!!document.querySelector('#todo-edit-urgent')]});
        })()` },
      { name: 'fill', js: `(function(){
          document.querySelector('#todo-edit').value='编辑后标题';
          document.querySelector('#todo-edit-due').value='2026-12-05';
          document.querySelector('#todo-edit-prio').value='2';
          document.querySelector('#todo-edit-tag').value='学习';
          document.querySelector('#todo-edit-notes').value='备注内容';
          return 'filled';
        })()` },
      { name: 'save', js: `(async function(){
          document.querySelector('[data-act="todo-save"]').click();
          await new Promise(function(r){setTimeout(r,800)});
          var f=document.querySelector('.todo-row');
          return JSON.stringify({
            title: f ? f.querySelector('.todo-title').innerText : null,
            meta: f && f.querySelector('.todo-meta') ? f.querySelector('.todo-meta').innerText : null,
            stillEditing: !!document.querySelector('#todo-edit')
          });
        })()` },
    ]);
    const hv = (name) => { try { return JSON.parse(stepOf(jh, name).probe.jsResult); } catch { return {}; } };

    const o = hv('open');
    C('H1 点编辑按钮能打开编辑表单', o.form === true, o);
    C('H2 表单含标题/截止/优先级/分类/备注/紧急 六个控件',
      o.form === true && Array.isArray(o.fields) && o.fields.every(Boolean), o);
    const sv = hv('save');
    C('H3 保存后标题已更新', sv.title === '编辑后标题', sv);
    C('H4 保存后日期/优先级/分类/备注都生效',
      typeof sv.meta === 'string' && sv.meta.includes('很重要') && sv.meta.includes('学习') && sv.meta.includes('备注内容'), sv);
    C('H5 保存后编辑表单自动关闭', sv.stillEditing === false, sv);
  }
  // ================= K) 四象限（重要 × 紧急） =================
  {
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }

    const jk = runProbe('matrix', [
      { name: 'seed', js: `(async function(){
          await window.__setTab('todos', null);
          var d=[['重要且紧急',1,1],['重要不紧急',1,0],['不重要但紧急',0,1],['都不急',0,0]];
          for(var i=0;i<d.length;i++){
            document.querySelector('#todo-input').value=d[i][0];
            document.querySelector('#todo-priority').value=String(d[i][1]);
            document.querySelector('#todo-urgent').value=String(d[i][2]);
            // 直接改 .value 不会触发 change，手动标记"控件被用过"
            state.composeTouched={due:false,prio:true,tag:false,urg:true};
            await addTodo(); await new Promise(function(r){setTimeout(r,350)});
          }
          state.todoFilter='matrix'; render();
          return JSON.stringify({q:state.todos.quadrant});
        })()` },
      { name: 'dom', js: `(function(){
          return JSON.stringify({
            cells: document.querySelectorAll('.matrix-cell').length,
            items: document.querySelectorAll('.matrix-item').length,
            counts: Array.prototype.map.call(document.querySelectorAll('.matrix-count'), function(e){return +e.innerText;}),
            perCell: Array.prototype.map.call(document.querySelectorAll('.matrix-cell'), function(c){
              var t = c.querySelector('.matrix-title');
              return t ? t.innerText : null;
            }),
          });
        })()` },
        { name: 'prio2', js: `(async function(){
            document.querySelector('#todo-input').value='很重要不紧急X';
            document.querySelector('#todo-priority').value='2';
            document.querySelector('#todo-urgent').value='0';
            state.composeTouched={due:false,prio:true,tag:false,urg:true};
            await addTodo(); await new Promise(function(r){setTimeout(r,400)});
            state.todoFilter='matrix'; render(); await new Promise(function(r){setTimeout(r,200)});
            var src=document.querySelector('.matrix-item');
            var cell=document.querySelector('.matrix-cell[data-drop="q1"]');
            src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            cell.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            cell.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            await new Promise(function(r){setTimeout(r,900)});
            var t=state.todos.todos[0];
            return JSON.stringify({p:t.priority,u:t.urgent});
          })()` },
        { name: 'menu', js: `(async function(){
            var b=document.querySelector('[data-act="todo-move"]');
            if(!b) return 'no-btn';
            b.click(); await new Promise(function(r){setTimeout(r,300)});
            return JSON.stringify({menu: !!document.querySelector('.move-menu'),
              opts: document.querySelectorAll('[data-act="todo-move-to"]').length});
          })()` },
    ]);
    const kv = (n) => { try { return JSON.parse(stepOf(jk, n).probe.jsResult); } catch { return {}; } };
    const q = kv('seed').q || {};
    C('K1 四象限计数各归 1 条', q.q1===1 && q.q2===1 && q.q3===1 && q.q4===1, q);
    const d = kv('dom');
    C('K2 矩阵渲染出 4 个格子', d.cells === 4, { cells: d.cells });
    C('K3 四条待办各落在对应格（按格内标题核对）',
      Array.isArray(d.perCell) &&
      d.perCell[0] === '重要且紧急' && d.perCell[1] === '重要不紧急' &&
      d.perCell[2] === '不重要但紧急' && d.perCell[3] === '都不急',
      { perCell: d.perCell });
    C('K4 每格计数都显示 1', Array.isArray(d.counts) && d.counts.length===4 && d.counts.every(function(x){return x===1}), d.counts);
  }
  // ================= M) 四象限拖拽 =================
  {
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }

    const jm = runProbe('drag', [
      { name: 'seed', js: `(async function(){
          await window.__setTab('todos', null);
          document.querySelector('#todo-input').value='很重要不紧急X';
          document.querySelector('#todo-priority').value='2';
          document.querySelector('#todo-urgent').value='0';
          state.composeTouched={due:false,prio:true,tag:false,urg:true};
          await addTodo(); await new Promise(function(r){setTimeout(r,400)});
          state.todoFilter='matrix'; render();
          await new Promise(function(r){setTimeout(r,200)});
          return JSON.stringify({q:state.todos.quadrant,
            draggable:document.querySelector('.matrix-item').draggable,
            p:state.todos.todos[0].priority});
        })()` },
      { name: 'chain', js: `(async function(){
          var src=document.querySelector('.matrix-item');
          var cell=document.querySelector('.matrix-cell[data-drop="q1"]');
          var dt1=new DataTransfer();
          // 真实形状：先 pointerdown 记起始元素，再 dragstart（fail-closed 后必须有这步）
          src.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));
          src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt1}));
          var started = !!state.dragTodoId;
          var dt2=new DataTransfer();
          cell.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt2}));
          var hl = cell.classList.contains('drop-over');
          var dt3=new DataTransfer();
          cell.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt3}));
          await new Promise(function(r){setTimeout(r,900)});
          var t=state.todos.todos[0];
          return JSON.stringify({started:started, highlighted:hl, q:state.todos.quadrant,
            p:t.priority, u:t.urgent});
        })()` },
      { name: 'menu', js: `(async function(){
          state.todoFilter='matrix'; render();
          await new Promise(function(r){setTimeout(r,250)});
          var b=document.querySelector('[data-act="todo-move"]');
          if(!b) return 'no-btn';
          b.click(); await new Promise(function(r){setTimeout(r,300)});
          return JSON.stringify({menu: !!document.querySelector('.move-menu'),
            opts: document.querySelectorAll('[data-act="todo-move-to"]').length});
        })()` },
      { name: 'risk', js: `(async function(){
          var out={};
          state.dragTodoId=null; state.dragDownEl=null;
          // ① 按钮上起拖必须被拒（真实 pointerdown 形状）
          var delBtn=document.querySelector('.todo-act.del');
          if(delBtn){
            delBtn.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));
            delBtn.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            out.btnDrag=state.dragTodoId;
          } else out.btnDrag=null;
          out.afterBtnDragLeft = document.querySelectorAll('.matrix-item.dragging').length;
          // ② 正常起拖 → 悬停两个格子，drop-over 必须只有 1 个（验证 $$ 修复）
          var items=document.querySelectorAll('.matrix-item');
          var cells=document.querySelectorAll('.matrix-cell');
          if(items.length && cells.length>=2){
            items[0].dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));
            items[0].dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            cells[0].dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            cells[1].dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            out.overAfterTwoHover = document.querySelectorAll('.matrix-cell.drop-over').length;
            // ③ 拖拽态存活时外部文件必须被拒
            var dt=new DataTransfer();
            try { dt.items.add(new File(['x'],'a.txt',{type:'text/plain'})); } catch(e) {}
            var ov=new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt});
            cells[0].dispatchEvent(ov);
            // 外部拖入：必须被拦（不导航、不改数据）。这里看 quadrant 有没有变。
            var qBefore = JSON.stringify(state.todos.quadrant);
            cells[0].dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
            await new Promise(function(r){setTimeout(r,300)});
            out.foreignRejected = (JSON.stringify(state.todos.quadrant) === qBefore);
            // ④ dragend 后视觉必须清零
            items[0].dispatchEvent(new DragEvent('dragend',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));
            out.dragLeft = document.querySelectorAll('.matrix-item.dragging').length;
            out.overLeft = document.querySelectorAll('.matrix-cell.drop-over').length;
          } else { out.overAfterTwoHover=-1; out.foreignRejected=false; out.dragLeft=-1; out.overLeft=-1; }
          return JSON.stringify(out);
        })()` },
    ]);
    const sm = (n) => { try { return JSON.parse(stepOf(jm, n).probe.jsResult); } catch { return {}; } };

    C('M1 矩阵项可拖动（draggable=true）', sm('seed').draggable === true, sm('seed'));
    C('M2 起点在 q2（重要·不紧急）', (sm('seed').q || {}).q2 === 1, sm('seed').q);
    C('M3 dragstart 能记下被拖条目', sm('chain').started === true, sm('chain'));
    C('M4 dragover 高亮目标格', sm('chain').highlighted === true, sm('chain'));
    C('M5 放下后条目移到 q1（重要·紧急）', (sm('chain').q || {}).q1 === 1 && (sm('chain').q || {}).q2 === 0, sm('chain').q);
    C('M6 拖拽保留 priority=2（不降级成 1）', sm('chain').p === 2 && sm('chain').u === 1, sm('chain'));
    C('M7 「移」按钮打开四格选择面板', sm('menu').menu === true && sm('menu').opts === 4, sm('menu'));
    // ---- 风险点断言（守门人指出 M1-M7 只覆盖 happy path，补上真实风险） ----
    const rc = (() => { try { return JSON.parse(stepOf(jm, 'risk').probe.jsResult); } catch { return {}; } })();
    C('M8 按钮上起拖被拒绝（不会误换象限）', rc.btnDrag === null, rc);
    C('M9 dragend 后视觉残留清零', rc.dragLeft === 0 && rc.overLeft === 0, rc);
    C('M9b 悬停两个格子时只有 1 个高亮（$ 生效）', rc.overAfterTwoHover === 1, rc);
    C('M10 外部文件拖入被拒绝', rc.foreignRejected === true, rc);
  }


  // ================= N) 重复待办（每天/工作日/每周N） =================
  {
    // 纯逻辑：规则解析 + 下一次日期
    const { parseRepeat, nextOccurrence } = require('../todo-store');
    C('N1 daily → 明天', nextOccurrence('daily', '2026-11-22', '2026-11-22') === '2026-11-23');
    C('N2 weekdays 周五 → 下周一', nextOccurrence('weekdays', '2026-11-20', '2026-11-20') === '2026-11-23');
    C('N3 weekly:1 周日 → 周一', nextOccurrence('weekly:1', '2026-11-22', '2026-11-22') === '2026-11-23');
    C('N4 monthly:31 一月 → 二月末', nextOccurrence('monthly:31', '2026-01-31', '2026-01-31') === '2026-02-28');
    C('N5 every:3d', nextOccurrence('every:3d', '2026-11-22', '2026-11-22') === '2026-11-25');
    C('N6 非法规则返回 null', parseRepeat('乱写') === null && parseRepeat('') === null);

    // 真链路：建一条每天的待办 → 勾完 → 自动冒出下一次
    const { DatabaseSync } = require('node:sqlite');
    fs.copyFileSync(REAL, COPY);
    { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }
    const jn = runProbe('repeat', [
      { name: 'seed', js: `(async function(){
          await window.__setTab('todos', null);
          var e=document.querySelector('#todo-input');
          e.value='背单词 每天';
          e.dispatchEvent(new Event('input',{bubbles:true}));
          await addTodo();
          await new Promise(function(r){setTimeout(r,600)});
          var t=state.todos.todos[0];
          return JSON.stringify({title:t?t.title:null, repeat:t?t.repeat:null, total:state.todos.total});
        })()` },
      { name: 'done', js: `(async function(){
          var t=state.todos.todos[0];
          if(!t) return 'no-todo';
          await toggleTodo(t.id);
          await new Promise(function(r){setTimeout(r,900)});
          return JSON.stringify({total:state.todos.total,
            rows:state.todos.todos.map(function(x){return {t:x.title,due:x.due_date,done:!!x.done_at,rep:x.repeat||null};})});
        })()` },
      { name: 'uncheck', js: `(async function(){
          var p = state.todos.todos.filter(function(x){return !!x.done_at;})[0];
          if(!p) return JSON.stringify({pending:-1,err:'no-done'});
          await toggleTodo(p.id);
          await new Promise(function(r){setTimeout(r,900)});
          var pend = state.todos.todos.filter(function(x){return !x.done_at;});
          return JSON.stringify({pending:pend.length, rows:state.todos.todos.map(function(x){return (x.done_at?'D':'U')+':'+(x.due_date||'-');})});
        })()` },
    ]);
    const nn = (n) => { try { return JSON.parse(stepOf(jn, n).probe.jsResult); } catch { return {}; } };
    const sd = nn('seed');
    C('N7 快速语法「每天」能被识别，并从标题剥掉', sd.title === '背单词' && sd.repeat === 'daily', sd);
    const dn = nn('done');
    const rows = dn.rows || [];
    // ⚠️ 2026-11-24 语义变更：从「新建一条」改成「原地滚动」——
    //    用户明确「一天不应该只有一个吗？」，所以同一个系列永远只留 1 条。
    C('N8 勾完原地滚动（仍然只有 1 条）', rows.length === 1, dn);
    C('N9 滚动后这条未完成且 due 推到下一次', rows[0] && !rows[0].done && !!rows[0].due, rows);
    C('N10 滚动不改标题', rows[0] && rows[0].t === '背单词', rows);
    // 滚动模式下取消勾选是**不可逆**的（条目已经滚到下一次了），
    // 探针里 uncheck 步骤找不到"已完成"的行是预期行为 → 断言改成"不会崩、不增条目"
    const un = nn('uncheck');
    C('N11 滚动后没有可取消的已完成行（预期，不是崩）',
      un.err === 'no-done' || (un.rows || []).length === 1, un);

    // 纯逻辑：这四轮守门修掉的边界（都曾在实测中出现过）
    const S = require('../todo-store');
    C('N12 monthly 本月还没到就用本月（不跳月）',
      S.nextOccurrence('monthly:15', '2026-11-05', '2026-11-05') === '2026-11-15');
    C('N13 monthly 本月已过才顺延',
      S.nextOccurrence('monthly:15', '2026-11-22', '2026-11-22') === '2026-12-15');
    C('N14 weekly 重复值会去重', S.parseRepeat('weekly:1,1').label === '每周一');
    C('N15 repeat 存库前 trim',
      (function () { const r = S.parseRepeat('  daily  '); return r && r.kind === 'daily'; })());
    C('N16 非法规则被拒', S.parseRepeat('乱写') === null);

    // 已完成待办：当天留下的判定（纯逻辑，跨天要靠它）
    {
      const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
      const grab = (name) => {
        const i = src.indexOf('function ' + name);
        if (i < 0) return '';
        let d = 0, j = i;
        for (; j < src.length; j += 1) {
          if (src[j] === '{') d += 1;
          else if (src[j] === '}') { d -= 1; if (d === 0) { j += 1; break; } }
        }
        return src.slice(i, j);
      };
      const vm = require('node:vm');
      const pad2 = (n) => String(n).padStart(2, '0');
      const ctx = { pad2, todayLocal: () => '2026-11-22' };
      vm.createContext(ctx);
      try { vm.runInContext(grab('localDayOf'), ctx); } catch { /* ignore */ }
      try { vm.runInContext(grab('doneToday'), ctx); } catch { /* ignore */ }
      if (typeof ctx.doneToday === 'function') {
        C('N21 当天完成的算"今天"',
          ctx.doneToday({ done_at: '2026-11-22T10:00:00.000Z' }, '2026-11-22') === true);
        C('N22 昨天完成的不算（第二天自动消失）',
          ctx.doneToday({ done_at: '2026-11-21T10:00:00.000Z' }, '2026-11-22') === false);
        C('N23 未完成不算', ctx.doneToday({ done_at: null }, '2026-11-22') === false);
        C('N39 凌晨 01:30 完成归入前一天（4am 前仍在当天，4am 后切出）',
          ctx.doneToday({ done_at: null, last_done_at: new Date(2026, 10, 28, 1, 30, 0).toISOString() }, '2026-11-27') === true
          && ctx.doneToday({ done_at: null, last_done_at: new Date(2026, 10, 28, 1, 30, 0).toISOString() }, '2026-11-28') === false);
      } else {
        C('N21-N23 doneToday 可抽取', false, {});
      }
    }

    // 数据层：迁移回填 / 删中间层不断链（2026-11-22 第五轮守门报的回归）
    {
      const { DatabaseSync } = require('node:sqlite');
      const tmp = 'D:\\WhaleGirl.Web\\_n17.sqlite';
      try { fs.unlinkSync(tmp); } catch {}
      // 老库形态：有 repeat_root、无 repeat_parent，头 + 一个子
      {
        const db = new DatabaseSync(tmp);
        db.exec("CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT, priority INTEGER NOT NULL DEFAULT 0, urgent INTEGER NOT NULL DEFAULT 0, due_date TEXT, tag TEXT, task_id TEXT, done_at TEXT, sort_order INTEGER NOT NULL DEFAULT 0, repeat TEXT, repeat_root TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
        db.exec("INSERT INTO todos (id,title,priority,urgent,repeat,repeat_root,created_at,updated_at) VALUES ('H','头',0,0,'daily','H','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z')");
        // ⚠️ 派生实例的标题本来就与头一致（spawn 出来的就是同名）；这里写「子」会让
        //    "跟父条比标题"的判定误以为用户改过名 → 夹具必须用真实形态。
        db.exec("INSERT INTO todos (id,title,priority,urgent,repeat,repeat_root,created_at,updated_at) VALUES ('C1','头',0,0,'daily','H','2026-11-21T00:00:00Z','2026-11-21T00:00:00Z')");
        db.close();
      }
      const st = new S.TodoStore(tmp, { isReal: false, allowRealWrite: true, onLog: () => {} });
      st.ensureTable();
      C('N17 迁移后首个子条挂上父（不是 NULL）', st.get('C1').repeat_parent === 'H', { par: st.get('C1').repeat_parent });
      const r1 = st.setDone('H', false);
      C('N18 迁移后取消勾选能撤到子', st.all().filter((x) => !x.done_at).length === 1, { retracted: r1.retracted });

      // 删中间层：子要重挂到祖父上，链不能断
      // ⚠️ 这里直接造三行（不再靠连续 setDone 派生）——新的防重规则下
      //    「勾完生成下一条」同系列只发生一次，派不出 A→B→C 这种链。
      {
        const at = new Date().toISOString();
        const ins = st.db.prepare("INSERT INTO todos (id,title,priority,urgent,due_date,repeat,repeat_root,repeat_parent,sort_order,created_at,updated_at) VALUES (?,?,0,0,?,'daily',?,?,0,?,?)");
        // ⚠️ 派生实例与头同名（spawn 出来的就是同名）；用 A/B/C 会让
        //    "跟父条比标题"的判定误判成用户改过名 → 夹具必须是真实形态。
        ins.run('GA', 'A', '2026-11-22', 'GA', null, at, at);
        ins.run('GB', 'A', '2026-11-23', 'GA', 'GA', at, at);
        ins.run('GC', 'A', '2026-11-24', 'GA', 'GB', at, at);
      }
      st.remove('GB');
      C('N19 删中间层后子重挂到祖父', st.get('GC') && st.get('GC').repeat_parent === 'GA', { par: st.get('GC') && st.get('GC').repeat_parent });
      const r2 = st.setDone('GA', false);
      C('N20 断了中间层仍能撤到孙', r2.retracted >= 1, { retracted: r2.retracted });

      // ⚠️ 连续勾选不能无限派生（2026-11-22 真实事故：4 分钟连造 15 代）
      {
        const a2 = st.create({ title: '连勾测试', due_date: '2026-11-22', repeat: 'daily' });
        let cid = a2.todo.id;
        const due0 = st.get(cid).due_date;
        for (let i = 0; i < 8; i += 1) {
          st.setDone(cid, true);
        }
        // 滚动模式：同一 id，due 会往后推（可能因"未来条目不滚"而停在某处）
        const after = st.get(cid);
        C('N24b 滚动不改 id（同一条）', !!after && after.id === cid, { id: after && after.id });
        const series = st.all().filter((x) => x.repeat_root === (a2.todo.repeat_root || a2.todo.id)
          || x.id === a2.todo.id || x.repeat_root === a2.todo.id);
        // ⚠️ 口径更正（2026-11-23）：连勾**本来就该**每天推进一代——
        //    之前要求"≤3 条"是错的断言，它把"系列能正常延续"当成缺陷了。
        //    真正的红线是：① 每次只推进一天/一个周期，不跳跃、不冒重复；② 任何时刻只有 1 条未完成。
        const dues = series.map((x) => x.due_date).filter(Boolean).sort();
        // 滚动模式：连勾**永远只有 1 条**，验证的是 due 有没有往后走
        C('N24 连勾后仍然只有 1 条（滚动模式）', series.length === 1, { n: series.length });
        C('N25 同一 due 不重复出现', new Set(dues).size === dues.length, { dues });
        // ⚠️ 口径：连勾到底时 pending 应该是 **0 或 1**——
        //    全部勾完就是 0（系列没有"下一次"了，因为勾的是未来条目不再派生）；
        //    中途停下就是 1。**绝不该是 2+**（那才是重复）。
        // ⚠️ 2026-11-24 roll-c D2：滚动后"取消勾选"必须一次就干净（清 last_done_at），
    //    否则界面显示成已完成、点一次没反应、要点两次。
    {
      const u = st.create({ title: '一次取消', due_date: '2026-11-24', repeat: 'daily' });
      st.setDone(u.todo.id, true);
      const mid = st.get(u.todo.id);
      C('N30 滚动后 last_done_at 有值（今天做过的痕迹）', !!mid.last_done_at, { last: mid.last_done_at });
      // ⚠️ 2026-11-25 用户实测「为什么是没有，我明明勾了」——滚动后 done_at 被清空，
      //    「已完成」筛选靠 last_done_at 兜底才能看到他勾的那条。
      C('N35 滚动后 done_at 为空但 last_done_at 有值（已完成靠它兜底）',
        !mid.done_at && !!mid.last_done_at, { done: mid.done_at, last: mid.last_done_at });
      st.setDone(u.todo.id, false);
      const after = st.get(u.todo.id);
      C('N31 取消勾选一次就清干净（done_at 与 last_done_at 都为 null）',
        !after.done_at && !after.last_done_at, { done: after.done_at, last: after.last_done_at });
    }
    // ⚠️ 2026-11-24 roll-g 缺陷1：清理残留时**不能删用户改过的派生实例**
    {
      const e = st.create({ title: '改过保护', due_date: '2026-11-24', repeat: 'daily' });
      const rootE = e.todo.repeat_root || e.todo.id;
      st.db.prepare(
        "INSERT INTO todos (id,title,due_date,done_at,repeat,repeat_root,repeat_parent,repeat_snap,sort_order,created_at,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      ).run('todo-edited1', '改过保护-我改的', '2026-11-29', null, 'daily', rootE, e.todo.id,
        JSON.stringify({ title: '改过保护', due_date: '2026-11-29', repeat: 'daily' }),
        90, new Date().toISOString(), new Date().toISOString());
      st.setDone(e.todo.id, true);
      const kept = !!st.get('todo-edited1');
      C('N32 用户改过的派生实例滚动后保留（不静默删）', kept, { kept });
      if (kept) st.db.prepare('DELETE FROM todos WHERE id = ?').run('todo-edited1');
    }
    // ⚠️ 2026-11-24 roll-h 缺陷1：老数据**没有 repeat_snap** 时也要能认出"用户改过"
    {
      const e2 = st.create({ title: '老无快照', due_date: '2026-11-24', repeat: 'daily' });
      const rootE2 = e2.todo.repeat_root || e2.todo.id;
      st.db.prepare(
        "INSERT INTO todos (id,title,due_date,done_at,repeat,repeat_root,repeat_parent,repeat_snap,sort_order,created_at,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      ).run('todo-nosnap1', '老无快照-我改名了', '2026-11-29', null, 'daily', rootE2, e2.todo.id,
        null, 91, new Date().toISOString(), new Date().toISOString());
      st.setDone(e2.todo.id, true);
      const kept2 = !!st.get('todo-nosnap1');
      C('N33 无快照的老派生实例改名后也保留', kept2, { kept: kept2 });
      if (kept2) st.db.prepare('DELETE FROM todos WHERE id = ?').run('todo-nosnap1');
    }
    // ⚠️ 2026-11-24 roll-h 缺陷2：与新 due 同日的**已完成历史行**必须保留（不能当重复副本删）
    {
      const e3 = st.create({ title: '同日历史', due_date: '2026-11-24', repeat: 'daily' });
      const rootE3 = e3.todo.repeat_root || e3.todo.id;
      st.db.prepare(
        "INSERT INTO todos (id,title,due_date,done_at,repeat,repeat_root,repeat_parent,sort_order,created_at,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).run('todo-hist9', '同日历史', '2026-11-25', '2026-11-24T10:00:00Z', 'daily', rootE3, e3.todo.id,
        92, new Date().toISOString(), new Date().toISOString());
      st.setDone(e3.todo.id, true);
      const kept3 = !!st.get('todo-hist9');
      C('N34 与新 due 同日的已完成历史行保留', kept3, { kept: kept3 });
      if (kept3) st.db.prepare('DELETE FROM todos WHERE id = ?').run('todo-hist9');
    }
    C('N26 未完成数不超过 1（连勾到底可以是 0）',
          series.filter((x) => !x.done_at).length <= 1,
          { pending: series.filter((x) => !x.done_at).length });

        // ⚠️ **用户 2026-11-24 原话「怎么还是有两个？一天不应该只有一个吗?」**
        //    这条专盯「同一标题在列表里出现两次」。所有 due 形态都要测。
        for (const due of ['2026-11-24', '2026-11-20', null, '2026-12-10']) {
          const label = '同日唯一-' + String(due);
          const one = st.create({ title: label, due_date: due, repeat: 'daily' });
          st.setDone(one.todo.id, true);
          st.setDone(one.todo.id, true);
          const same = st.all().filter((x) => x.title === label);
          C('N29 due=' + String(due) + ' 勾两次仍只有 1 条（用户报的重复）',
            same.length === 1, { n: same.length, dues: same.map((x) => x.due_date) });
        }
        // ⚠️ 2026-11-23 用户截图实测的回归：勾「未来那条」不该再生成
        {
          const f = st.create({ title: '未来条目不推进', due_date: '2026-12-10', repeat: 'daily' });
          const rf = st.setDone(f.todo.id, true);
          const rowsF = st.all().filter((x) => x.title === '未来条目不推进');
          // ⚠️ 2026-11-24 roll-e 缺陷3：勾未来条目**必须往前滚一格**，
          //    否则 done_at 留着、系列永久停在已完成（"提前做完 → 每日任务从此消失"）。
          C('N27 勾未来条目滚动到下一个发生点', !!rf.spawned && rf.spawned.due_date > '2026-12-10',
            { spawned: rf.spawned && rf.spawned.due_date });
          C('N28 未来条目勾完后系列仍只 1 条', rowsF.length === 1, { n: rowsF.length });
          C('N28b 未来条目勾完后不是"已完成"状态',
            rowsF[0] && !rowsF[0].done_at, { done: rowsF[0] && rowsF[0].done_at });
        }
        // 4am 换日口径：03:59 属前一天、04:00 起进入第二天
        {
          const before4 = S.todayLocal(new Date(2026, 10, 28, 3, 59, 59));
          const at4 = S.todayLocal(new Date(2026, 10, 28, 4, 0, 0));
          C('N36 凌晨 03:59 待办逻辑日仍属前一天', before4 === '2026-11-27', { before4 });
          C('N37 凌晨 04:00 待办逻辑日进入当天', at4 === '2026-11-28', { at4 });

          const night = st.create({ title: '熬夜打卡', due_date: '2026-11-27', repeat: 'daily' });
          const rn = st.setDone(night.todo.id, true, new Date(2026, 10, 28, 1, 30, 0));
          C('N38 凌晨 01:30 勾昨日每日待办滚到次日（04:00 后）而非跳过一天',
            !!rn.spawned && rn.spawned.due_date === '2026-11-28',
            { due: rn.spawned && rn.spawned.due_date });

          const P4 = require('../todo-parse');
          const pToday = P4.parse('今天 交电费', new Date(2026, 10, 28, 1, 30, 0));
          const pTmr = P4.parse('明天 交电费', new Date(2026, 10, 28, 1, 30, 0));
          C('N40 快速语法凌晨 01:30 按 4am 换日解析今天/明天',
            pToday.due === '2026-11-27' && pTmr.due === '2026-11-28',
            { pToday: pToday.due, pTmr: pTmr.due });
        }

      }
      st.db.close();
      try { fs.unlinkSync(tmp); } catch {}
    }

    // ================= R) 渲染层跨天自动刷新验证 =================
    {
      const { DatabaseSync } = require('node:sqlite');
      fs.copyFileSync(REAL, COPY);
      { const d = new DatabaseSync(COPY); d.exec('DROP TABLE IF EXISTS todos'); d.close(); }

      const jr = runProbe('rollover', [
        { name: 'open', tab: 'todos' },
        { name: 'seed', js: `(async function(){
          document.querySelector('#todo-input').value = '每天 每日打卡测';
          await addTodo();
          await new Promise(function(r){ setTimeout(r, 400); });
          var t = state.todos.todos[0];
          await toggleTodo(t.id);
          await new Promise(function(r){ setTimeout(r, 400); });
          document.querySelector('#todo-input').value = '未提交草稿';
          var doneBefore = !!document.querySelector('.todo-check.on');
          var RealDate = window.Date;
          var offset = 25 * 3600 * 1000;
          function ShiftedDate() {
            if (arguments.length === 0) return new RealDate(RealDate.now() + offset);
            return new (Function.prototype.bind.apply(RealDate, [null].concat(Array.prototype.slice.call(arguments))))();
          }
          ShiftedDate.now = function(){ return RealDate.now() + offset; };
          ShiftedDate.UTC = RealDate.UTC;
          ShiftedDate.parse = RealDate.parse;
          ShiftedDate.prototype = RealDate.prototype;
          window.Date = ShiftedDate;
          var flipped = false;
          try { flipped = await window.WGApp.checkDayRollover(); }
          finally { window.Date = RealDate; }
          var doneAfter = !!document.querySelector('.todo-check.on');
          var draft = (document.querySelector('#todo-input') || {}).value || '';
          return JSON.stringify({ doneBefore: doneBefore, flipped: flipped, doneAfter: doneAfter, draft: draft });
        })()` },
      ]);
      let rv = {};
      try { rv = JSON.parse(stepOf(jr, 'seed').probe.jsResult); } catch {}
      C('R1 窗口不重启跨天时 checkDayRollover 自动刷新待办状态并保留输入草稿',
        rv.doneBefore === true && rv.flipped === true && rv.doneAfter === false && rv.draft === '未提交草稿', rv);
    }
  }


  // ---- 汇总 ----
  const pass = cases.filter((c) => c.pass).length;
  const fail = cases.length - pass;
  console.log('\n============ 待办自检 ============');
  for (const c of cases) {
    console.log((c.pass ? 'PASS  ' : 'FAIL  ') + c.name
      + (c.pass ? '' : '   →  ' + JSON.stringify(c.detail).slice(0, 300)));
  }
  console.log('\n合计 ' + cases.length + ' 条，通过 ' + pass + '，失败 ' + fail);
  fs.writeFileSync(path.join(EV, 'todo-selfcheck.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), total: cases.length, pass, fail, cases,
  }, null, 2), 'utf8');
  process.exitCode = fail ? 1 : 0;
}

main();

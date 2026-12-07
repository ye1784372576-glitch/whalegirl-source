'use strict';

(() => {
  const A = window.WGApp;
  const { wg, $, $$, esc, pad2, todoTodayLocal, state, toast } = A;

  const TODO_FILTERS = [
    { key: 'all', label: '全部' },
    { key: 'matrix', label: '四象限' },
    { key: 'today', label: '今天' },
    { key: 'overdue', label: '逾期' },
    { key: 'active', label: '未完成' },
    { key: 'done', label: '已完成' },
  ];

  const QUADRANTS = [
    { key: 'q1', title: '重要 · 紧急', hint: '立刻做', cls: 'q1' },
    { key: 'q2', title: '重要 · 不紧急', hint: '排计划', cls: 'q2' },
    { key: 'q3', title: '不重要 · 紧急', hint: '快办或委派', cls: 'q3' },
    { key: 'q4', title: '不重要 · 不紧急', hint: '可以不做', cls: 'q4' },
  ];

  const TODO_REPEATS = [
    { value: '', label: '不重复' },
    { value: 'daily', label: '每天' },
    { value: 'weekdays', label: '工作日' },
    { value: 'weekly:1', label: '每周一' },
    { value: 'weekly:3', label: '每周三' },
    { value: 'weekly:5', label: '每周五' },
    { value: 'monthly:1', label: '每月 1 号' },
    { value: 'monthly:15', label: '每月 15 号' },
  ];

  const TODO_PRIORITY_MARK = { 2: '很重要', 1: '重要', 0: '' };

  function todayEffective() {
    const boxDay = (state.todos && state.todos.today) || '';
    const nowDay = todoTodayLocal();
    return boxDay > nowDay ? boxDay : nowDay;
  }

  function isDoneVisual(t, today) {
    const day = today || todayEffective();
    if (t.done_at) return true;
    if (t.last_done_at) return A.localDayOf(t.last_done_at) === day;
    return false;
  }

  function sortForMatrix(list, today) {
    return list.slice().sort((a, b) => {
      const da = isDoneVisual(a, today) ? 1 : 0;
      const db = isDoneVisual(b, today) ? 1 : 0;
      if (da !== db) return da - db;
      if (da === 1) return String(b.done_at).localeCompare(String(a.done_at));
      return 0;
    });
  }

  function quadrantOf(t) {
    const imp = (t.priority || 0) >= 1;
    const urg = !!t.urgent;
    if (imp && urg) return 'q1';
    if (imp) return 'q2';
    if (urg) return 'q3';
    return 'q4';
  }

  function repeatLabel(v) {
    const hit = TODO_REPEATS.find((r) => r.value === v);
    if (hit) return hit.label;
    const m = /^every:(\d+)d$/.exec(String(v || ''));
    if (m) return '每 ' + m[1] + ' 天';
    const w = /^weekly:([\d,]+)$/.exec(String(v || ''));
    if (w) return '每周' + [...new Set(w[1].split(','))].map((d) => '一二三四五六日'[Number(d) - 1]).join('、');
    const mo = /^monthly:(\d{1,2})$/.exec(String(v || ''));
    if (mo) return '每月 ' + mo[1] + ' 号';
    return v || '';
  }

  function repeatOptionsWith(current) {
    const v = String(current || '');
    if (!v || TODO_REPEATS.some((r) => r.value === v)) return TODO_REPEATS;
    return [...TODO_REPEATS, { value: v, label: repeatLabel(v) }];
  }

  function dueLabel(due, today) {
    if (!due) return '';
    if (due === today) return '今天到期';
    const dayMs = (s) => {
      const [y, m, d] = s.split('-').map(Number);
      return Date.UTC(y, m - 1, d);
    };
    const diff = Math.round((dayMs(due) - dayMs(today)) / 86400000);
    if (diff === 1) return '明天到期';
    if (diff === -1) return '逾期 1 天';
    if (diff < -1) return `逾期 ${-diff} 天`;
    if (diff > 1 && diff <= 14) return `还有 ${diff} 天`;
    return due.slice(5).replace('-', '-');
  }

  function visibleTodos() {
    const box = state.todos;
    if (!box || !box.todos) return [];
    const today = todayEffective();
    const f = state.todoFilter || 'all';
    const tag = state.todoTag || null;
    return box.todos.filter((t) => {
      if (tag && t.tag !== tag) return false;
      if (f === 'matrix') return !t.done_at || isDoneVisual(t, today);
      if (f === 'active') return !t.done_at;
      if (f === 'done') return !!t.done_at || A.doneToday(t, today);
      if (f === 'today') return !t.done_at && t.due_date === today;
      if (f === 'overdue') return !t.done_at && !!t.due_date && t.due_date < today;
      return true;
    }).sort((a, b) => {
      const da = isDoneVisual(a, today) ? 1 : 0;
      const db = isDoneVisual(b, today) ? 1 : 0;
      if (da !== db) return da - db;
      if (da) return String(b.done_at || b.last_done_at || '').localeCompare(String(a.done_at || a.last_done_at || ''));
      const ad = a.due_date || '9999-99-99';
      const bd = b.due_date || '9999-99-99';
      if (ad !== bd) return ad < bd ? -1 : 1;
      return (a.sort_order || 0) - (b.sort_order || 0);
    });
  }

  function editDraft(t, field) {
    const byId = state.editDraftByTodo && state.editDraftByTodo[t.id];
    if (byId && Object.prototype.hasOwnProperty.call(byId, field)) return byId[field];
    const d = state.todoEditDraft;
    if (typeof d === 'string' && field === 'title' && state.todoEditing === t.id) return d;
    if (d && typeof d === 'object' && d.todoId === t.id && Object.prototype.hasOwnProperty.call(d, field)) {
      return d[field];
    }
    if (field === 'due') return t.due_date || '';
    if (field === 'priority') return t.priority || 0;
    if (field === 'urgent') return !!t.urgent;
    if (field === 'repeat') return t.repeat || '';
    if (field === 'tag') return t.tag || '';
    if (field === 'notes') return t.notes || '';
    if (field === 'title') return t.title;
    return '';
  }

  function todoRowHtml(t, today) {
    const done = isDoneVisual(t, today);
    const late = !done && t.due_date && t.due_date < today;
    const due = dueLabel(t.due_date, today);
    const prio = t.urgent ? '紧急' : (TODO_PRIORITY_MARK[t.priority || 0] || '');
    const rep = t.repeat ? repeatLabel(t.repeat) : '';
    const cls = ['todo-row', done ? 'done' : '', late ? 'late' : '', t.urgent && !done ? 'urgent' : '']
      .filter(Boolean).join(' ');

    return `<li class="${cls}" data-todo="${esc(t.id)}">
      <button class="todo-check${done ? ' on' : ''}" type="button" data-act="todo-toggle"
              data-id="${esc(t.id)}" aria-pressed="${done}"
              aria-label="${done ? '标记为未完成' : '标记为已完成'}">
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M3.4 8.6l3 3 6.2-7" stroke="currentColor" stroke-width="2"
                stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
      <div class="todo-body">
        ${state.todoEditing === t.id
      ? `<div class="todo-editform">
           <input class="todo-edit" id="todo-edit" type="text" maxlength="60"
                  value="${esc(editDraft(t, 'title'))}" autocomplete="off" placeholder="要做的事" />
           <div class="todo-editrow">
             <label><span>截止</span><input id="todo-edit-due" type="date" value="${esc(editDraft(t, 'due'))}" /></label>
             <label><span>优先级</span>
               <select id="todo-edit-prio">
                 <option value="0"${Number(editDraft(t, 'priority')) === 0 ? ' selected' : ''}>普通</option>
                 <option value="1"${Number(editDraft(t, 'priority')) === 1 ? ' selected' : ''}>重要</option>
                 <option value="2"${Number(editDraft(t, 'priority')) === 2 ? ' selected' : ''}>很重要</option>
               </select>
             </label>
             <label><span>分类</span><input id="todo-edit-tag" type="text" maxlength="12"
                    value="${esc(editDraft(t, 'tag'))}" placeholder="可不填" /></label>
             <label class="todo-urgent"><span>紧急</span>
               <input id="todo-edit-urgent" type="checkbox" ${editDraft(t, 'urgent') ? 'checked' : ''} />
             </label>
             <label><span>重复</span>
               <select id="todo-edit-repeat">
                 ${repeatOptionsWith(editDraft(t, 'repeat')).map((r) => `<option value="${r.value}" ${(editDraft(t, 'repeat') || '') === r.value ? 'selected' : ''}>${r.label}</option>`).join('')}
               </select>
             </label>
           </div>
           <input id="todo-edit-notes" type="text" maxlength="500"
                  value="${esc(editDraft(t, 'notes'))}" placeholder="备注（可不填）" />
           <div class="todo-editbtns">
             <button class="btn small primary" type="button" data-act="todo-save" data-id="${esc(t.id)}">保存</button>
             <button class="btn small ghost" type="button" data-act="todo-cancel">取消</button>
           </div>
         </div>`
      : `<div class="todo-title" title="${esc(t.title)}（点一下可改）"
           data-act="todo-edit" data-id="${esc(t.id)}">${esc(t.title)}</div>`}
        ${(due || prio || rep || t.tag || t.notes) ? `<div class="todo-meta">
          ${prio ? `<span class="todo-tag prio${t.urgent ? 2 : (t.priority || 0)}">${esc(prio)}</span>` : ''}
          ${due ? `<span class="todo-due${late ? ' late' : ''}">${esc(due)}</span>` : ''}
          ${rep ? `<span class="todo-tag repeat" title="勾完会自动生成下一次">${esc(rep)}</span>` : ''}
          ${t.tag ? `<span class="todo-tag">${esc(t.tag)}</span>` : ''}
          ${t.notes ? `<span class="todo-note" title="${esc(t.notes)}">${esc(t.notes)}</span>` : ''}
        </div>` : ''}
      </div>
      <div class="todo-acts">
        ${done ? '' : `<button class="todo-act focus" type="button" data-act="todo-focus"
          data-id="${esc(t.id)}" data-title="${esc(t.title)}" title="用这条待办开一轮专注">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.7"/>
            <path d="M12 7.8V12l2.8 1.8" stroke="currentColor" stroke-width="1.7"
                  stroke-linecap="round" stroke-linejoin="round"/>
          </svg>专注</button>`}
        <button class="todo-act edit" type="button" data-act="todo-open-edit"
                data-id="${esc(t.id)}" title="编辑这条（标题/日期/优先级/分类/备注）"
                aria-label="编辑「${esc(t.title)}」">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4.5 19.5l.9-3.6L15.8 5.5a2 2 0 012.8 2.8L8.1 18.6l-3.6.9z"
                  stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="todo-act del${state.confirmDel === t.id ? ' confirming' : ''}" type="button" data-act="todo-del"
                data-id="${esc(t.id)}" data-title="${esc(t.title)}" title="${state.confirmDel === t.id ? '再点一次确认删除' : '删除这条待办'}"
                aria-label="删除「${esc(t.title)}」">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M5.5 8.2h13M9.6 8.2V6.4h4.8v1.8M7.2 8.2l.7 10.1h8.2l.7-10.1"
                  stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>
    </li>`;
  }

  function quadTargetFlags(toQ, cur) {
    const curPrio = Number(cur && cur.priority) || 0;
    const important = (toQ === 'q1' || toQ === 'q2');
    const urgent = (toQ === 'q1' || toQ === 'q3') ? 1 : 0;
    let priority;
    if (important) {
      const memo = state.prioMemo && state.prioMemo[cur.id];
      priority = curPrio >= 1 ? curPrio : (memo >= 1 ? memo : 1);
    } else {
      if (curPrio >= 1 && cur && cur.id) {
        state.prioMemo = state.prioMemo || {};
        state.prioMemo[cur.id] = curPrio;
      }
      priority = 0;
    }
    return { priority, urgent };
  }

  function clearDragVisuals() {
    Array.from($$('.matrix-item.dragging') || []).forEach((el) => el.classList.remove('dragging'));
    Array.from($$('.matrix-cell.drop-over') || []).forEach((el) => el.classList.remove('drop-over'));
  }

  function onMatrixDragStart(e) {
    if (state.tab !== 'todos' || !$('.matrix-grid')) return;
    const li = e.target && e.target.closest ? e.target.closest('.matrix-item') : null;
    if (!li) return;
    const downEl = state.dragDownEl;
    state.dragDownEl = null;
    if (downEl) {
      if (downEl.closest && downEl.closest('button')) { e.preventDefault(); return; }
    } else {
      e.preventDefault();
      return;
    }
    state.dragTodoId = li.dataset.todo;
    state.dragFromQ = li.dataset.q;
    li.classList.add('dragging');
    clearTimeout(state.dragTimer);
    state.dragTimer = setTimeout(() => {
      state.dragTodoId = null; state.dragFromQ = null; clearDragVisuals();
    }, 30000);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', li.dataset.todo); } catch { /* ignore */ }
    }
  }

  function onMatrixDragEnd() {
    state.dragTodoId = null;
    state.dragFromQ = null;
    clearTimeout(state.dragTimer);
    state.dragTimer = 0;
    clearDragVisuals();
  }

  function onMatrixDragOver(e) {
    if (!state.dragTodoId) return;
    if (e.dataTransfer && e.dataTransfer.types) {
      const types = Array.from(e.dataTransfer.types);
      if (types.includes('Files') || types.includes('text/uri-list')) return;
    }
    const grid = e.target && e.target.closest ? e.target.closest('.matrix-grid') : null;
    if (!grid) return;
    const cell = e.target && e.target.closest ? e.target.closest('.matrix-cell') : null;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    if (!cell) return;
    if (!cell.classList.contains('drop-over')) {
      Array.from($$('.matrix-cell.drop-over') || []).forEach((el) => el.classList.remove('drop-over'));
      cell.classList.add('drop-over');
    }
  }

  function todoMoveMenuHtml() {
    const id = state.moveTodoId;
    if (!id) return '';
    const cur = ((state.todos && state.todos.todos) || []).find((x) => x.id === id && !x.done_at);
    if (!cur) return '';
    const curQ = quadrantOf(cur);
    const opts = QUADRANTS.map((q) => `<button class="btn small ${q.key === curQ ? 'ghost' : ''}" type="button"
        data-act="todo-move-to" data-q="${q.key}" ${q.key === curQ ? 'disabled' : ''}>
        <span class="mm-q">${esc(q.title)}</span><span class="mm-h">${esc(q.hint)}</span>
      </button>`).join('');
    return `<div class="move-menu" role="dialog" aria-modal="true" aria-labelledby="move-menu-title">
      <div class="move-menu-title" id="move-menu-title">把「${esc(cur.title)}」移到：</div>
      <div class="move-menu-opts">${opts}</div>
      <button class="btn small ghost move-cancel" type="button" data-act="todo-move-cancel">取消</button>
    </div>`;
  }

  function todoMatrixHtml(rows, today) {
    const groups = { q1: [], q2: [], q3: [], q4: [] };
    rows.filter((r) => !r.done_at || A.doneToday(r, today)).forEach((t) => groups[quadrantOf(t)].push(t));
    for (const k of Object.keys(groups)) groups[k] = sortForMatrix(groups[k], today);

    const cell = (q) => {
      const list = groups[q.key];
      const items = list.length
        ? `<ul class="matrix-list">${list.map((t) => `
            <li class="matrix-item${isDoneVisual(t, today) ? ' done' : ''}" data-todo="${esc(t.id)}" data-q="${q.key}"
                draggable="${isDoneVisual(t, today) ? 'false' : 'true'}" tabindex="0"
                title="${isDoneVisual(t, today) ? '今天已完成（次日 4:00 自动重置）' : '拖动可换象限（或按「移」按钮/回车）'}">
              <span class="matrix-grip" aria-hidden="true">⠿</span>
              <button class="todo-check${isDoneVisual(t, today) ? ' on' : ''}" type="button" data-act="todo-toggle" data-id="${esc(t.id)}"
                      aria-pressed="${isDoneVisual(t, today) ? 'true' : 'false'}"
                      aria-label="${isDoneVisual(t, today) ? '撤销完成' : '标记为已完成'}"
                      title="${isDoneVisual(t, today) ? '撤销完成' : '标记为已完成'}">
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M3.4 8.6l3 3 6.2-7" stroke="currentColor" stroke-width="2"
                        stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <span class="matrix-title" title="${esc(t.title)}" data-act="todo-edit" data-id="${esc(t.id)}"><span class="mt-text">${esc(t.title)}</span></span>
              ${t.due_date ? `<span class="matrix-due${t.due_date < today ? ' late' : ''}${t.due_date > today ? ' future' : ''}">${esc(dueLabel(t.due_date, today))}</span>` : ''}
              ${t.repeat ? `<span class="matrix-tag repeat">${esc(repeatLabel(t.repeat))}</span>` : ''}
              ${t.tag ? `<span class="matrix-tag">${esc(t.tag)}</span>` : ''}
              <button class="todo-act move" type="button" data-act="todo-move" data-id="${esc(t.id)}"
                      title="移到其它象限（触屏/键盘用）" aria-label="移动「${esc(t.title)}」到其它象限">移</button>
              <button class="todo-act focus" type="button" data-act="todo-focus" data-id="${esc(t.id)}" data-title="${esc(t.title)}" title="开始专注">专注</button>
              <button class="todo-act edit" type="button" data-act="todo-open-edit"
                      data-id="${esc(t.id)}" title="编辑" aria-label="编辑「${esc(t.title)}」">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M4.5 19.5l.9-3.6L15.8 5.5a2 2 0 012.8 2.8L8.1 18.6l-3.6.9z"
                        stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <button class="todo-act del${state.confirmDel === t.id ? ' confirming' : ''}" type="button" data-act="todo-del"
                      data-id="${esc(t.id)}" data-title="${esc(t.title)}" title="${state.confirmDel === t.id ? '再点一次确认删除' : '删除'}"
                      aria-label="${state.confirmDel === t.id ? '再点一次确认删除' : '删除「' + esc(t.title) + '」'}">×</button>
            </li>`).join('')}</ul>`
        : '<div class="matrix-empty">没有</div>';
      return `<section class="matrix-cell ${q.cls}" data-drop="${q.key}">
        <div class="matrix-head">
          <span class="matrix-title-text">${q.title}</span>
          <span class="matrix-hint">${q.hint}</span>
          <span class="matrix-count">${list.length}</span>
        </div>
        ${items}
      </section>`;
    };

    return `<div class="matrix-grid">${QUADRANTS.map(cell).join('')}</div>${todoMoveMenuHtml()}`;
  }

  function todoDynamicHtml() {
    const box = state.todos;
    if (!box) return '';
    const today = todayEffective();
    const counts = box.counts || { total: 0, active: 0, done: 0, today: 0, overdue: 0 };
    const tags = box.tags || [];
    const rows = visibleTodos();

    const filterChips = TODO_FILTERS.map((f) => {
      const tagNow = state.todoTag || null;
      const allRows = (box.todos || []).filter((r) => !tagNow || r.tag === tagNow);
      const n = allRows.filter((r) => {
        if (f.key === 'matrix') return !r.done_at || A.doneToday(r, today);
        if (f.key === 'all') return true;
        if (f.key === 'today') return !r.done_at && r.due_date === today;
        if (f.key === 'overdue') return !r.done_at && !!r.due_date && r.due_date < today;
        if (f.key === 'done') return !!r.done_at || A.doneToday(r, today);
        return !r.done_at;
      }).length;
      return `<button class="todo-filter${(state.todoFilter || 'all') === f.key ? ' active' : ''}"
        type="button" data-act="todo-filter" data-filter="${f.key}">
        ${esc(f.label)}<span class="n">${n}</span></button>`;
    }).join('');

    const tagChips = tags.length ? `<div class="todo-tags">
        <button class="todo-tagchip${!state.todoTag ? ' active' : ''}" type="button"
                data-act="todo-tag" data-tag="">全部</button>
        ${tags.map((g) => `<button class="todo-tagchip${state.todoTag === g ? ' active' : ''}"
          type="button" data-act="todo-tag" data-tag="${esc(g)}">${esc(g)}</button>`).join('')}
      </div>` : '';

    const isMatrix = (state.todoFilter || 'all') === 'matrix' && !state.todoEditing;
    const list = isMatrix
      ? todoMatrixHtml(rows, today)
      : rows.length
      ? `<ul class="todo-list">${rows.map((t) => todoRowHtml(t, today)).join('')}</ul>`
      : `<div class="todo-empty">${
        (state.todoFilter === 'matrix') ? '还没有待办，四象限是空的。'
          : (state.todoFilter === 'done') ? '还没有勾掉的事。'
          : (state.todoFilter === 'overdue') ? '没有逾期的事，很好。'
            : (state.todoFilter === 'today') ? '今天没有到期的事。'
              : '还没记下要做的事，在上面写一条。'
      }</div>`;

    return `
      <div class="todo-bar">
        <div class="todo-filters">${filterChips}</div>
        ${tagChips}
      </div>

      ${list}

      <p class="page-foot todo-foot">
        ${counts.total} 条待办 · 未完成 <b>${counts.active}</b> · 今天到期 <b>${counts.today}</b>${counts.overdue ? ` · <b class="late">逾期 ${counts.overdue}</b>` : ''} · 每日 04:00 换日
      </p>`;
  }

  function todoClearBtnHtml(counts) {
    return counts.done > 0
      ? `<button class="btn small ghost${state.confirmClear ? ' confirming' : ''}" type="button" data-act="todo-clear-done">
          ${state.confirmClear ? '再点一次确认清空' : ('清掉已完成 ' + counts.done + ' 条')}</button>`
      : '';
  }

  function pageTodos() {
    const box = state.todos;
    const err = state.todoErr;

    if (!box) {
      return `<div class="page-head todo-head"><div><h1>待办</h1>
          <p class="page-sub">把要做的事记下来，做完勾掉。可以一键开一轮专注。</p></div></div>
        ${err ? `<div class="empty">读取待办失败：<b>${esc(err)}</b></div>` : '<div class="empty">正在读取…</div>'}`;
    }

    const counts = box.counts || { total: 0, active: 0, done: 0, today: 0, overdue: 0 };
    const tags = box.tags || [];
    const writable = box.writable !== false;
    const roNote = writable ? '' :
      `<div class="todo-ro">真库只读模式：这里的改动不会落库。要以 <b>--allow-real-write</b> 启动才能保存。</div>`;

    return `
      <div class="page-head todo-head">
        <div>
          <h1>待办</h1>
          <p class="page-sub">记下要做的事，做完勾掉；点「专注」直接用这条开一轮计时。</p>
        </div>
        <div class="head-side" id="todo-clear-slot">
          ${todoClearBtnHtml(counts)}
        </div>
      </div>

      ${roNote}

      <div class="todo-compose">
        <input id="todo-input" type="text" maxlength="60" autocomplete="off"
               placeholder="要做的事 —— 可以直接写「明天 交电费 @生活 !!」，回车就加上" />
        <div class="todo-preview" id="todo-preview" hidden></div>
        <div class="todo-compose-row">
          <label class="todo-field">
            <span>截止</span>
            <input id="todo-due" type="date" />
          </label>
          <label class="todo-field">
            <span>优先级</span>
            <select id="todo-priority">
              <option value="0">普通</option>
              <option value="1">重要</option>
              <option value="2">很重要</option>
            </select>
          </label>
          <label class="todo-field grow">
            <span>分类</span>
            <input id="todo-tag" type="text" maxlength="12" list="todo-tag-list"
                   placeholder="可不填" autocomplete="off" />
            <datalist id="todo-tag-list">${tags.map((g) => `<option value="${esc(g)}"></option>`).join('')}</datalist>
          </label>
          <label class="todo-field">
            <span>紧急</span>
            <select id="todo-urgent">
              <option value="0">不紧急</option>
              <option value="1">紧急</option>
            </select>
          </label>
          <label class="todo-field">
            <span>重复</span>
            <select id="todo-repeat">
              ${TODO_REPEATS.map((r) => `<option value="${r.value}">${r.label}</option>`).join('')}
            </select>
          </label>
          <button class="btn primary" type="button" data-act="todo-add" ${writable ? '' : 'disabled'}>加上</button>
        </div>
        <details class="todo-syntax" ${state.todoSyntaxOpen ? 'open' : ''}>
          <summary>一行写完日期 / 优先级 / 分类</summary>
          <div class="todo-syntax-body">
            <code>明天</code> <code>后天</code> <code>下周三</code> <code>周五前</code>
            <code>3 天后</code> <code>11月25日</code> <code>2026-12-01</code>
            <span class="sep">·</span>
            <code>!!</code> 紧急 <code>!</code> 重要
            <span class="sep">·</span>
            <code>每天</code> <code>每个工作日</code> <code>每周一</code> <code>每月15号</code>
            <span class="sep">·</span>
            <code>@生活</code> 或 <code>#开发</code> 分类
            <div class="todo-syntax-note">下面三个控件填了就以控件为准，没填才用这行字里的。</div>
          </div>
        </details>
        <div id="todo-compose-err">${state.todoErr ? `<div class="inline-msg bad">${esc(state.todoErr)}</div>` : ''}</div>
      </div>

      <div id="todo-dynamic">${todoDynamicHtml()}</div>`;
  }

  /**
   * 局部刷新待办区（不销毁 .todo-compose，保留用户输入与焦点）。
   * 若当前不在待办页或动态槽位尚不存在，回退到整页 render()。
   */
  function renderTodosDynamic() {
    const dyn = $('#todo-dynamic');
    if (state.tab !== 'todos' || !dyn || !state.todos) {
      A.render();
      return;
    }
    const active = document.activeElement;
    const activeInDyn = !!(active && dyn.contains(active) && active.id);
    const focusId = activeInDyn ? active.id : null;
    const focusSel = focusId ? (active.selectionStart || 0) : 0;

    if (state.moveTodoId && !((state.todos && state.todos.todos) || []).some((x) => x.id === state.moveTodoId && !x.done_at)) {
      state.moveTodoId = null;
    }

    const counts = state.todos.counts || { total: 0, active: 0, done: 0, today: 0, overdue: 0 };
    const clearSlot = $('#todo-clear-slot');
    if (clearSlot) clearSlot.innerHTML = todoClearBtnHtml(counts);

    const errSlot = $('#todo-compose-err');
    if (errSlot) errSlot.innerHTML = state.todoErr ? `<div class="inline-msg bad">${esc(state.todoErr)}</div>` : '';

    const tagList = $('#todo-tag-list');
    if (tagList) tagList.innerHTML = (state.todos.tags || []).map((g) => `<option value="${esc(g)}"></option>`).join('');

    dyn.innerHTML = todoDynamicHtml();
    clearDragVisuals();
    paintTodoFocusBtn();

    if (focusId) {
      const fe = document.getElementById(focusId);
      if (fe && typeof fe.focus === 'function') {
        fe.focus();
        if (typeof fe.setSelectionRange === 'function' && fe.type === 'text') {
          try { fe.setSelectionRange(focusSel, focusSel); } catch { /* ignore */ }
        }
      }
    }
    A.syncWindowStats();
  }

  function clearComposeInputs() {
    const el = $('#todo-input'); if (el) el.value = '';
    const d = $('#todo-due'); if (d) d.value = '';
    const p = $('#todo-priority'); if (p) p.value = '0';
    const g = $('#todo-tag'); if (g) g.value = '';
    const u = $('#todo-urgent'); if (u) u.value = '0';
    const rp = $('#todo-repeat'); if (rp) rp.value = '';
    const pv = $('#todo-preview'); if (pv) { pv.hidden = true; pv.innerHTML = ''; }
    state.composeDraft = null;
    state.resetCompose = false;
  }

  function paintTodoPreview() {
    const box = $('#todo-preview');
    const input = $('#todo-input');
    if (!box || !input) return;
    const raw = input.value;
    if (!raw || !raw.trim() || !window.WGTodoParse) { box.hidden = true; box.innerHTML = ''; return; }

    const manualDue = ($('#todo-due') || {}).value || null;
    const manualPrio = Number((($('#todo-priority') || {}).value) || 0);
    const manualTag = ($('#todo-tag') || {}).value || null;
    const p = window.WGTodoParse.parse(raw);

    const touched = state.composeTouched || {};
    const due = touched.due ? (manualDue || null) : (manualDue || p.due);
    const prio = touched.prio ? manualPrio : (manualPrio || p.priority);
    const tag = touched.tag ? (manualTag || null) : (manualTag || p.tag);
    const urgSel = ($('#todo-urgent') || {}).value === '1';
    const urgent = touched.urg ? urgSel : (urgSel || p.urgent === true);

    const bits = [];
    if (due) {
      const curDay = todoTodayLocal();
      const late = due < curDay;
      bits.push('<span class="pv-due' + (late ? ' late' : '') + '">' + esc(dueLabel(due, curDay)) + '</span>');
    }
    if (prio || urgent) {
      const pCls = urgent ? 2 : prio;
      bits.push('<span class="pv-prio p' + pCls + '">' + (urgent ? '紧急' : (prio === 2 ? '很重要' : '重要')) + '</span>');
    }
    if (tag) bits.push('<span class="pv-tag">@' + esc(tag) + '</span>');
    {
      const repSel = ($('#todo-repeat') || {}).value || '';
      const rep = touched.rep ? repSel : (repSel || p.repeat || '');
      if (rep) bits.push('<span class="pv-rep">' + esc(repeatLabel(rep)) + '</span>');
    }

    if (!String(p.title || '').trim()) {
      box.innerHTML = '<span class="pv-label">还差</span>一句要做的事（只写日期不行）';
      box.hidden = false;
      return;
    }
    if (!bits.length) { box.hidden = true; box.innerHTML = ''; return; }
    const titleShown = p.title || raw.trim();
    box.innerHTML = '<span class="pv-label">将记成</span>「' + esc(titleShown) + '」' + bits.join('');
    box.hidden = false;
  }

  function startEditTodo(id) {
    const box = state.todos;
    const t = box && (box.todos || []).find((x) => x.id === id);
    if (!t) return;
    const cur = $('#todo-edit');
    if (state.todoEditing && state.todoEditing !== id && cur) {
      state.editDraftByTodo = state.editDraftByTodo || {};
      state.editDraftByTodo[state.todoEditing] = {
        todoId: state.todoEditing,
        title: cur.value,
        due: ($('#todo-edit-due') || {}).value || '',
        priority: Number(($('#todo-edit-prio') || {}).value) || 0,
        tag: ($('#todo-edit-tag') || {}).value || '',
        notes: ($('#todo-edit-notes') || {}).value || '',
        urgent: !!($('#todo-edit-urgent') || {}).checked,
        repeat: ($('#todo-edit-repeat') || {}).value || '',
      };
    }
    state.todoEditing = id;
    state.todoEditDraft = (state.editDraftByTodo && state.editDraftByTodo[id]) || t.title;
    renderTodosDynamic();
    setTimeout(() => {
      const el = $('#todo-edit');
      if (el) { el.focus(); el.select(); }
    }, 0);
  }

  function cancelEditTodo() {
    if (state.todoEditing && state.editDraftByTodo) delete state.editDraftByTodo[state.todoEditing];
    state.todoEditing = null;
    state.todoEditDraft = '';
    renderTodosDynamic();
  }

  async function saveTodoEdit(id) {
    if (state.todoSaving) return;
    state.todoSaving = true;
    try { return await saveTodoEditInner(id); } finally { state.todoSaving = false; }
  }

  async function saveTodoEditInner(id) {
    const tEl = $('#todo-edit');
    const dueEl = $('#todo-edit-due');
    const prioEl = $('#todo-edit-prio');
    const tagEl = $('#todo-edit-tag');
    const noteEl = $('#todo-edit-notes');
    const ugEl = $('#todo-edit-urgent');
    const title = tEl ? tEl.value : '';
    if (!title || !title.trim()) {
      toast('标题不能为空', 'bad');
      if (tEl) tEl.focus();
      return;
    }
    const snapshot = {
      todoId: id,
      title,
      due: dueEl ? dueEl.value : '',
      priority: prioEl ? Number(prioEl.value) || 0 : 0,
      tag: tagEl ? tagEl.value : '',
      notes: noteEl ? noteEl.value : '',
      urgent: ugEl ? ugEl.checked : false,
      repeat: ($('#todo-edit-repeat') || {}).value || '',
    };
    try {
      const r = await wg.todoUpdate(id, {
        title: snapshot.title,
        due: snapshot.due,
        priority: snapshot.priority,
        tag: snapshot.tag,
        notes: snapshot.notes,
        urgent: snapshot.urgent,
        repeat: snapshot.repeat,
      });
      if (!r || !r.ok) {
        state.todoEditDraft = snapshot;
        toast((r && (r.message || r.code)) || '保存失败', 'bad');
        renderTodosDynamic();
        setTimeout(() => { const x = $('#todo-edit'); if (x) { x.focus(); x.setSelectionRange(x.value.length, x.value.length); } }, 0);
        return;
      }
      state.todoEditing = null;
      state.todoEditDraft = '';
      if (state.editDraftByTodo) delete state.editDraftByTodo[id];
      await A.loadTodos();
      renderTodosDynamic();
      toast('已保存', 'good');
    } catch (e) {
      state.todoEditDraft = snapshot;
      toast(String((e && e.message) || e), 'bad');
      renderTodosDynamic();
    }
  }

  async function addTodo() {
    if (state.todoSubmitting) return;
    state.todoSubmitting = true;
    try { return await addTodoInner(); } finally { state.todoSubmitting = false; }
  }

  async function addTodoInner() {
    const input = $('#todo-input');
    const dueEl = $('#todo-due');
    const prioEl = $('#todo-priority');
    const tagEl = $('#todo-tag');
    if (!input) return;

    const raw = input.value;
    if (!raw || !raw.trim()) {
      state.todoErr = '先写一条要做的事。';
      input.focus();
      renderTodosDynamic();
      return;
    }

    const parsed = (window.WGTodoParse
      ? window.WGTodoParse.parse(raw)
      : { title: raw.trim(), due: null, priority: 0, tag: null, hints: [] });
    const title = (parsed.title === undefined || parsed.title === null) ? raw.trim() : parsed.title;
    if (!String(title).trim()) {
      state.todoErr = '还得写一句要做的事（只写日期不行）。';
      input.focus();
      renderTodosDynamic();
      return;
    }

    const touched = state.composeTouched || {};
    const manualDue = (dueEl && dueEl.value) ? dueEl.value : null;
    const manualPrio = prioEl ? Number(prioEl.value) || 0 : 0;
    const dueTouched = !!touched.due;
    const prioTouched = !!touched.prio;
    const urgTouched = !!touched.urg;
    const tagTouched = !!touched.tag;
    const manualTag = tagEl && tagEl.value ? tagEl.value : null;
    const urgentEl = $('#todo-urgent');
    const urRepeatEl = $('#todo-repeat');

    const payload = {
      title,
      due: dueTouched ? (manualDue || null) : (manualDue || parsed.due || null),
      priority: prioTouched ? manualPrio : (parsed.priority || 0),
      tag: tagTouched ? (manualTag || null) : (parsed.tag || null),
      urgent: urgTouched ? (urgentEl && urgentEl.value === '1') : (parsed.urgent === true),
      repeat: (touched.rep ? ((urRepeatEl && urRepeatEl.value) || '') : (urRepeatEl && urRepeatEl.value) || parsed.repeat || ''),
    };
    try {
      const r = await wg.todoCreate(payload);
      if (!r || !r.ok) {
        state.todoErr = (r && (r.message || r.code)) || '添加失败';
        renderTodosDynamic();
        input.focus();
        return;
      }
      state.todoErr = null;
      state.composeTouched = {};
      clearComposeInputs();
      await A.loadTodos();
      renderTodosDynamic();
      setTimeout(() => { const el = $('#todo-input'); if (el) el.focus(); }, 0);
      const bits = [];
      if (payload.due) bits.push('截止 ' + dueLabel(payload.due, todoTodayLocal()));
      if (payload.urgent) bits.push('紧急');
      else if (payload.priority) bits.push(payload.priority === 2 ? '很重要' : '重要');
      if (payload.tag) bits.push('@' + payload.tag);
      const f = state.todoFilter || 'all';
      const today0 = todoTodayLocal();
      const visibleNow =
        (f === 'all') || (f === 'active') || (f === 'matrix') ||
        (f === 'today' && payload.due === today0) ||
        (f === 'overdue' && !!payload.due && payload.due < today0);
      const tagOk = !state.todoTag || String(payload.tag || '').trim() === String(state.todoTag).trim();
      const hiddenByFilter = !visibleNow || !tagOk;
      toast(bits.length
        ? '加上了「' + r.todo.title + '」· ' + bits.join(' · ') + (hiddenByFilter ? '（在其它筛选下可见）' : '')
        : '加上了「' + r.todo.title + '」' + (hiddenByFilter ? '（在其它筛选下可见）' : ''), 'good');
    } catch (e) {
      state.todoErr = String((e && e.message) || e);
      renderTodosDynamic();
    }
  }

  async function toggleTodo(id) {
    const box = state.todos;
    const t = box && (box.todos || []).find((x) => x.id === id);
    if (!t) return;
    const visualDone = isDoneVisual(t, todayEffective());
    try {
      const r = await wg.todoDone(id, !visualDone);
      if (!r || !r.ok) { toast((r && (r.message || r.code)) || '没能保存', 'bad'); return; }
      let firstRect = null;
      if (!visualDone) {
        const before = document.querySelector('.matrix-item[data-todo="' + id + '"]');
        if (before) firstRect = before.getBoundingClientRect();
      }
      await A.loadTodos();
      if (!visualDone) state.justDoneId = id;
      renderTodosDynamic();
      if (state.justDoneId === id) {
        const el = document.querySelector('.matrix-item[data-todo="' + id + '"]');
        if (el) {
          el.classList.add('just-done');
          if (firstRect) {
            const last = el.getBoundingClientRect();
            const dy = firstRect.top - last.top;
            if (Math.abs(dy) > 2) {
              el.style.transition = 'none';
              el.style.transform = 'translateY(' + dy + 'px)';
              void el.offsetHeight;
              el.style.transition = 'transform .42s cubic-bezier(.22,1,.36,1), opacity .42s ease';
              el.style.transform = 'translateY(0)';
              const clear = () => { el.style.transition = ''; el.style.transform = ''; };
              el.addEventListener('transitionend', clear, { once: true });
              setTimeout(clear, 600);
            }
          }
          setTimeout(() => { el.classList.remove('just-done'); state.justDoneId = null; }, 600);
        } else {
          state.justDoneId = null;
        }
      }
      if (r.spawned) {
        toast('已完成，这条滚到了 ' + (r.spawned.due_date || '下次') + '（' + repeatLabel(r.spawned.repeat) + '）', 'good');
      } else if (r.retracted) {
        toast('已取消，收回了 ' + r.retracted + ' 条自动生成的下一次', 'good');
      } else if (r.done && t.repeat) {
        const root = t.repeat_root || t.id;
        const sameSeries = ((state.todos && state.todos.todos) || [])
          .filter((x) => !x.done_at && x.repeat_root && x.repeat_root === root);
        if (sameSeries.length) {
          toast('已完成。这个系列的「下一次」已经在列表里了，不用再勾', 'good');
        } else if (t.due_date && t.due_date > todayEffective()) {
          toast('已完成。这是 ' + dueLabel(t.due_date, todayEffective()) + ' 那条，提前做完了', 'good');
        } else {
          toast('已完成。这条重复规则没有生成下一次（规则=' + repeatLabel(t.repeat) + '）', 'bad');
        }
      }
    } catch (e) { toast(String((e && e.message) || e), 'bad'); }
  }

  async function removeTodo(id, title) {
    if (state.confirmDel !== id) {
      state.confirmDel = id;
      renderTodosDynamic();
      setTimeout(() => { if (state.confirmDel === id) { state.confirmDel = null; renderTodosDynamic(); } }, 3000);
      return;
    }
    state.confirmDel = null;
    {
      const all = (state.todos && state.todos.todos) || [];
      const target = all.find((x) => x.id === id);
      if (target && target.repeat && !target.done_at) {
        const others = all.filter((x) => x.repeat_root && x.repeat_root === target.repeat_root && !x.done_at && x.id !== id);
        if (!others.length) toast('这是重复系列的唯一下一次，删掉后不再自动出现', 'bad');
      }
    }
    try {
      const r = await wg.todoRemove(id);
      if (!r || !r.ok) { toast((r && (r.message || r.code)) || '删除失败', 'bad'); return; }
      if (state.editDraftByTodo) delete state.editDraftByTodo[id];
      if (state.todoEditing === id) { state.todoEditing = null; state.todoEditDraft = ''; }
      await A.loadTodos();
      renderTodosDynamic();
      toast('删掉了「' + title + '」');
    } catch (e) { toast(String((e && e.message) || e), 'bad'); }
  }

  async function clearDoneTodos() {
    if (state.confirmClear !== true) {
      state.confirmClear = true;
      renderTodosDynamic();
      setTimeout(() => { if (state.confirmClear) { state.confirmClear = null; renderTodosDynamic(); } }, 3000);
      return;
    }
    state.confirmClear = null;
    try {
      const r = await wg.todoClearDone();
      if (!r || !r.ok) { toast((r && (r.message || r.code)) || '清理失败', 'bad'); return; }
      state.todoEditing = null;
      state.todoEditDraft = '';
      state.editDraftByTodo = {};
      await A.loadTodos();
      renderTodosDynamic();
      toast('清掉了 ' + r.removed + ' 条');
    } catch (e) { toast(String((e && e.message) || e), 'bad'); }
  }

  async function moveTodoToQuadrant(id, toQ) {
    if (state.todos && state.todos.writable === false) {
      toast('当前是真库只读模式，改动不会保存', 'bad');
      renderTodosDynamic();
      return;
    }
    const cur = ((state.todos && state.todos.todos) || []).find((x) => x.id === id);
    const flags = quadTargetFlags(toQ, cur || {});
    try {
      const r = await wg.todoUpdate(id, { priority: flags.priority, urgent: flags.urgent });
      if (!r || !r.ok) { toast((r && (r.message || r.code)) || '移动失败', 'bad'); renderTodosDynamic(); return; }
      await A.loadTodos();
      renderTodosDynamic();
      const qName = (QUADRANTS.find((q) => q.key === toQ) || {}).title || toQ;
      toast('已移到「' + qName + '」', 'good');
    } catch (err) {
      toast(String((err && err.message) || err), 'bad');
      renderTodosDynamic();
    }
  }

  async function onMatrixDrop(e) {
    const cell = e.target && e.target.closest ? e.target.closest('.matrix-cell') : null;
    if (!cell) {
      if (state.dragTodoId) {
        e.preventDefault();
        clearDragVisuals(); state.dragTodoId = null; state.dragFromQ = null;
        clearTimeout(state.dragTimer); state.dragTimer = 0;
        renderTodosDynamic();
      }
      return;
    }
    if (!state.dragTodoId) return;
    if (e.dataTransfer && e.dataTransfer.types) {
      const types = Array.from(e.dataTransfer.types);
      if (types.includes('Files') || types.includes('text/uri-list')) return;
    }
    e.preventDefault();
    const toQ = cell.dataset.drop;
    const id = state.dragTodoId;
    const fromQ = state.dragFromQ;
    const stillThere = ((state.todos && state.todos.todos) || []).some((x) => x.id === id);
    if (!stillThere) {
      clearDragVisuals(); state.dragTodoId = null; state.dragFromQ = null;
      clearTimeout(state.dragTimer); state.dragTimer = 0;
      renderTodosDynamic();
      return;
    }
    clearDragVisuals();
    state.dragTodoId = null;
    state.dragFromQ = null;
    clearTimeout(state.dragTimer);
    state.dragTimer = 0;
    if (!toQ || !id || toQ === fromQ) { renderTodosDynamic(); return; }
    if (state.todos && state.todos.writable === false) {
      toast('当前是真库只读模式，改动不会保存', 'bad');
      renderTodosDynamic();
      return;
    }
    await moveTodoToQuadrant(id, toQ);
  }

  async function focusTodo(id, title) {
    try {
      const r = await wg.todoFocus(id);
      if (!r || !r.ok) { toast((r && (r.message || r.code)) || '没能开始专注', 'bad'); return; }
      if (r.status) state.timer = r.status;
      await A.loadTodos();
      await A.loadTaskList();
      await A.refreshTimer();
      A.setTab('focus');
      toast('开始专注「' + title + '」', 'good');
    } catch (e) { toast(String((e && e.message) || e), 'bad'); }
  }

  function paintTodoFocusBtn() {
    const t = state.timer;
    const running = !!(t && (t.status === 'running' || t.status === 'paused'));
    $$('.todo-act.focus').forEach((b) => {
      b.disabled = running;
      b.title = running
        ? (t && t.status === 'paused' ? '当前这轮是暂停状态，先继续或结束它' : '已经在计时了，先结束当前这轮')
        : '用这条待办开一轮专注';
    });
  }

  A.pages.todos = pageTodos;
  A.renderTodosDynamic = renderTodosDynamic;
  A.clearDragVisuals = clearDragVisuals;
  A.onMatrixDragStart = onMatrixDragStart;
  A.onMatrixDragEnd = onMatrixDragEnd;
  A.onMatrixDragOver = onMatrixDragOver;
  A.onMatrixDrop = onMatrixDrop;
  A.moveTodoToQuadrant = moveTodoToQuadrant;
  A.paintTodoPreview = paintTodoPreview;
  A.startEditTodo = startEditTodo;
  A.cancelEditTodo = cancelEditTodo;
  A.saveTodoEdit = saveTodoEdit;
  A.addTodo = addTodo;
  A.toggleTodo = toggleTodo;
  A.removeTodo = removeTodo;
  A.clearDoneTodos = clearDoneTodos;
  A.focusTodo = focusTodo;
  A.paintTodoFocusBtn = paintTodoFocusBtn;
  Object.assign(window, {
    addTodo, toggleTodo, startEditTodo, cancelEditTodo, saveTodoEdit,
    removeTodo, clearDoneTodos, focusTodo,
  });
})();

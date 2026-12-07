'use strict';

/* ==========================================================================
   小督 WhaleGirl · 渲染层主协调器（导航 / 状态同步 / 生命周期）
   ========================================================================== */

(() => {
  const A = window.WGApp;
  const { wg, $, $$, pad2, clockOf, todayLocal, todoTodayLocal, ICON, NAV, state, toast, renderDiag } = A;

  function localDayOf(iso) {
    const s = String(iso || '');
    if (!s) return '';
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s.slice(0, 10);
    // 凌晨 00:00~03:59 归入前一天，与待办 4am 换日口径一致
    const shift = d.getHours() < 4 ? 1 : 0;
    const ld = new Date(d.getFullYear(), d.getMonth(), d.getDate() - shift);
    return ld.getFullYear() + '-' + pad2(ld.getMonth() + 1) + '-' + pad2(ld.getDate());
  }

  function doneToday(t, today) {
    const cur = today || (typeof todoTodayLocal === 'function' ? todoTodayLocal() : todayLocal());
    if (!t.done_at) {
      if (!t.last_done_at) return false;
      return localDayOf(t.last_done_at) === cur;
    }
    return localDayOf(t.done_at) === cur;
  }

  let tickHandle = null;
  let quietHandle = null;
  let rolloverHandle = null;
  let rolloverBusy = false;
  let knownTodoDay = todoTodayLocal();
  let knownCalDay = todayLocal();

  function msUntilNextDayBoundary(now = new Date()) {
    const t = now.getTime();
    const y = now.getFullYear();
    const m = now.getMonth();
    const d = now.getDate();
    const candidates = [
      new Date(y, m, d, 4, 0, 1, 0).getTime(),
      new Date(y, m, d + 1, 0, 0, 1, 0).getTime(),
      new Date(y, m, d + 1, 4, 0, 1, 0).getTime(),
    ].filter((ms) => ms > t);
    return Math.max(1000, Math.min(...candidates) - t);
  }

  function scheduleDayRollover() {
    if (rolloverHandle) { clearTimeout(rolloverHandle); rolloverHandle = null; }
    rolloverHandle = setTimeout(() => { checkDayRollover(); }, msUntilNextDayBoundary());
  }

  async function checkDayRollover() {
    if (!state.booted || rolloverBusy) return false;
    const todoDayNow = todoTodayLocal();
    const calDayNow = todayLocal();
    const todoChanged = todoDayNow !== knownTodoDay;
    const calChanged = calDayNow !== knownCalDay;
    if (!todoChanged && !calChanged) return false;

    rolloverBusy = true;
    try {
      knownTodoDay = todoDayNow;
      knownCalDay = calDayNow;
      if (todoChanged) {
        state.justDoneId = null;
        await loadTodos();
      }
      if (calChanged) {
        if (state.usageHistDate === knownCalDay) state.usageHistDate = calDayNow;
        await Promise.all([loadReminders(), loadCheckin(), loadPomodoro(), loadRecent()]);
        if (state.tab === 'stats') await loadStats();
        if (state.tab === 'screen' && typeof A.loadScreenData === 'function') await A.loadScreenData();
        paintPill();
      }
      if (state.tab === 'todos') {
        if (typeof A.renderTodosDynamic === 'function' && $('#todo-dynamic')) {
          A.renderTodosDynamic();
        } else {
          render();
        }
      } else if (state.tab === 'screen') {
        if (typeof A.renderScreenDynamic === 'function' && $('#screen-dynamic')) {
          A.renderScreenDynamic();
        } else if (calChanged) {
          render();
        }
      } else if (calChanged) {
        render();
      }
      return true;
    } finally {
      rolloverBusy = false;
      scheduleDayRollover();
    }
  }

  function syncWindowStats() {
    window.__stats = {
      tab: state.tab,
      period: state.period,
      drillScope: state.scope,
      drillView: state.view,
    };
  }

  function tickVisibleClocks() {
    if (document.hidden) return;
    paintPill();
    if (state.tab === 'focus') A.paintTimerNow();
    if (state.tab === 'reminders') A.paintCountdown();
  }

  function startClocks() {
    if (tickHandle) clearInterval(tickHandle);
    if (quietHandle) clearInterval(quietHandle);

    const startIntervals = () => {
      if (tickHandle) clearInterval(tickHandle);
      tickHandle = setInterval(tickVisibleClocks, 500);
      if (quietHandle) clearInterval(quietHandle);
      quietHandle = setInterval(() => {
        checkDayRollover();
        if (document.hidden) return;
        normalizeQuiet();
        paintQuiet();
      }, 30000);
    };

    scheduleDayRollover();
    if (!document.hidden) startIntervals();

    // 窗口隐藏到托盘或最小化时停止 500ms 定时器，回到可见时立即检查换日并恢复
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
        if (quietHandle) { clearInterval(quietHandle); quietHandle = null; }
      } else {
        checkDayRollover();
        normalizeQuiet();
        paintQuiet();
        tickVisibleClocks();
        startIntervals();
      }
    });
    window.addEventListener('focus', () => { checkDayRollover(); });
  }

  /* ---------------------------------------------------------------- 导航 */

  function buildRail() {
    const nav = $('#nav');
    nav.innerHTML = NAV.map((n) => `
      <button class="rail-item${n.key === state.tab ? ' active' : ''}" type="button"
              role="tab" aria-selected="${n.key === state.tab}" data-tab="${n.key}" tabindex="0">
        ${ICON[n.key]}<span>${n.label}</span>
      </button>`).join('');
    const foot = document.createElement('div');
    foot.className = 'rail-foot';
    foot.id = 'rail-foot';
    nav.appendChild(foot);
    paintRailFoot();
  }

  function paintRailFoot() {
    const el = $('#rail-foot');
    if (!el) return;
    const t = state.pomo && state.pomo.today ? state.pomo.today : null;
    el.innerHTML = t ? `<b>${t.pomodoros}</b><span>今日番茄</span>` : '';
  }

  function syncRail() {
    $$('.rail-item').forEach((el) => {
      const on = el.dataset.tab === state.tab;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  async function setTab(tab, { silent = false } = {}) {
    if (!NAV.some((n) => n.key === tab)) return;
    {
      const sc0 = $('.main');
      if (sc0 && state.tab !== tab) {
        state.scrollByTab = state.scrollByTab || {};
        state.scrollByTab[state.tab] = sc0.scrollTop;
        state.pendingScrollRestore = tab;
        sc0.scrollTop = 0;
      }
    }
    state.tab = tab;
    syncRail();
    if (tab === 'stats') { A.adoptBootDrill(); await loadStats(); }
    if (tab === 'screen' && typeof A.loadScreenData === 'function') { await A.loadScreenData(); }
    if (tab === 'reminders' && !silent) await loadReminders();
    if (tab === 'focus') { await refreshTimer(); await loadRecent(); }
    if (tab !== 'todos' && state.todoEditing) {
      toast('未保存的修改已丢弃');
      state.todoEditing = null; state.todoEditDraft = '';
    }
    if (tab !== 'todos') {
      state.editDraftByTodo = {};
      const ci = $('#todo-input');
      if (ci) {
        state.composeDraft = {
          input: ci.value,
          due: ($('#todo-due') || {}).value || '',
          prio: ($('#todo-priority') || {}).value || '0',
          tag: ($('#todo-tag') || {}).value || '',
          urg: ($('#todo-urgent') || {}).value || '0',
          rep: ($('#todo-repeat') || {}).value || '',
        };
      }
    }
    state.moveTodoId = null;
    if (tab === 'todos') await loadTodos();
    render();
    syncWindowStats();
  }

  /* ---------------------------------------------------------------- 取数 */

  async function loadAppInfo() {
    try { state.appInfo = await wg.appInfo(); } catch (e) { state.appInfo = { dbOk: false, dbError: String(e && e.message || e) }; }
  }

  async function loadReminders() {
    try {
      const r = await wg.getReminders();
      state.reminders = r.rows || [];
      state.next = r.next || null;
      state.remErr = null;
    } catch (e) {
      state.reminders = [];
      state.next = null;
      state.remErr = String(e && e.message || e);
    }
  }

  async function loadCheckin() {
    try { state.checkin = await wg.getCheckinSummary(); } catch { state.checkin = null; }
  }

  async function loadPomodoro() {
    try {
      state.pomo = await wg.getPomodoro();
      const fm = state.pomo && Number(state.pomo.focusMinutes);
      if (!state.timer || state.timer.status === 'idle') state.minutes = Number.isFinite(fm) && fm > 0 ? fm : state.minutes;
    } catch { /* 保底：pomo 为空时页面用默认值 */ }
    paintRailFoot();
  }

  async function loadTaskList() {
    try {
      const r = await wg.taskList();
      state.taskList = (r && r.tasks) ? r : { tasks: [], selectedTaskId: null, writable: false };
      state.taskErr = (r && r.ok === false) ? (r.message || r.code) : null;
    } catch (e) {
      state.taskList = { tasks: [], selectedTaskId: null, writable: false };
      state.taskErr = String(e && e.message || e);
    }
  }

  async function loadTodos() {
    if (!wg.todoList) { state.todoErr = '这个版本没有待办接口。'; return; }
    try {
      const r = await wg.todoList();
      if (r && r.ok === false) {
        state.todos = {
          todos: [], tags: [], counts: { total: 0, active: 0, done: 0, today: 0, overdue: 0 },
          writable: false, today: todoTodayLocal(),
        };
        state.todoErr = r.message || r.code || '读取失败';
        return;
      }
      state.todos = r;
      state.todoErr = null;
      if (state.todoTag && !(r.tags || []).includes(state.todoTag)) state.todoTag = null;
    } catch (e) {
      state.todos = null;
      state.todoErr = String((e && e.message) || e);
    }
  }

  async function loadRecent() {
    try { state.recent = await wg.getRecentFocus(6); } catch { state.recent = { ok: false, rows: [] }; }
  }

  async function loadAvailability() {
    try {
      const s = await wg.getStats('all');
      state.availability = s.available || null;
      if (!state.view) state.period = A.pickDefaultPeriod(state.availability);
    } catch { state.availability = null; }
  }

  async function loadStats({ keepScope = true } = {}) {
    if (!keepScope) state.scope = { month: null, day: null };
    A.adoptBootDrill();
    try {
      state.view = await wg.getStatsDrill(state.period, state.scope);
    } catch (e) {
      state.view = null;
      toast('统计数据读取失败：' + (e && e.message || e), 'bad');
    }
  }

  async function refreshTimer() {
    try { state.timer = await wg.getTimer(); } catch { /* 保持旧值 */ }
    if (state.timer && state.timer.phaseMinutes && state.timer.status !== 'running') {
      state.minutes = state.timer.phase === 'focus' ? state.timer.minutes : state.minutes;
    }
    paintPill();
    if (state.tab === 'focus') A.paintTimerNow();
  }

  /* ---------------------------------------------------------------- 免打扰 & 胶囊 */

  function normalizeQuiet() {
    try {
      const raw = JSON.parse(localStorage.getItem('wg.quiet') || 'null');
      state.quiet = window.WGQuiet.normalize(raw, new Date());
    } catch { state.quiet = window.WGQuiet.normalize(null, new Date()); }
    return state.quiet;
  }

  function paintQuiet() {
    const btn = $('#btn-quiet');
    if (!btn) return;
    const q = state.quiet || normalizeQuiet();
    btn.classList.toggle('active', !!q.active);
    btn.title = q.active
      ? `免打扰中：到 ${window.WGQuiet.untilLabel(q)} 恢复（点这里改）`
      : '免打扰：静音一段时间内不弹窗（提醒照常记录）';
    const sub = $('#quiet-sub');
    if (sub) {
      sub.textContent = q.active
        ? `已静音到 ${window.WGQuiet.untilLabel(q)}。期间提醒照常判定，只是不弹窗。`
        : '静音期间不弹窗，提醒照常判定';
    }
    const payload = { until: q.active ? q.until : null, reason: q.active ? (q.reason || null) : null };
    const key = JSON.stringify(payload);
    if (key !== state.lastQuietSent) {
      state.lastQuietSent = key;
      wg.setQuiet(payload);
    }
    paintPill();
  }

  function setQuiet(kind) {
    const now = new Date();
    const next = kind === 'cancel' ? window.WGQuiet.normalize(null, now)
      : window.WGQuiet.normalize(window.WGQuiet.preset(kind, now), now);
    try { localStorage.setItem('wg.quiet', JSON.stringify({ until: next.until, reason: next.reason })); } catch { /* 忽略 */ }
    state.quiet = next;
    paintQuiet();
    const menu = $('#quiet-menu');
    if (menu) menu.hidden = true;
    $('#btn-quiet')?.setAttribute('aria-expanded', 'false');
    toast(next.active ? `已静音到 ${window.WGQuiet.untilLabel(next)}` : '已取消静音', 'good');
  }

  function paintPill() {
    const txt = $('#pill-text');
    const dot = $('#pill-dot');
    if (!txt || !dot) return;
    const t = state.timer;
    const q = state.quiet || normalizeQuiet();
    dot.className = 'pill-dot';
    if (t && t.status === 'running') {
      dot.classList.add('gold');
      txt.textContent = `${t.phase === 'focus' ? '专注中' : '休息中'} · ${clockOf(A.timerLeft())}`;
      return;
    }
    if (t && t.status === 'paused') {
      dot.classList.add('gold');
      txt.textContent = `已暂停 · 剩 ${clockOf(t.remainingMs)}`;
      return;
    }
    if (q.active) {
      dot.classList.add('gold');
      txt.textContent = `免打扰到 ${window.WGQuiet.untilLabel(q)}`;
      return;
    }
    if (state.next) {
      dot.classList.add('idle');
      txt.textContent = `${state.next.tomorrow ? '明天' : '下次提醒'} ${state.next.time}`;
      return;
    }
    dot.classList.add('idle');
    txt.textContent = state.reminders ? '今天没有提醒' : '正在读取…';
  }

  /* ---------------------------------------------------------------- 主题切换 */

  let themeSwitchTimer = 0;

  function paintThemeSwitch(theme) {
    const t = String(theme || '').toLowerCase() === 'light' ? 'light' : 'dark';
    state.theme = t;
    document.documentElement.dataset.theme = t;
    $$('.theme-opt').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.themeOpt === t ? 'true' : 'false');
    });
  }

  async function setTheme(next) {
    const target = String(next || '').toLowerCase() === 'light' ? 'light' : 'dark';
    if (target === state.theme) return { ok: true, theme: target, unchanged: true };
    const root = document.documentElement;
    root.classList.add('theme-switching');
    clearTimeout(themeSwitchTimer);
    themeSwitchTimer = setTimeout(() => { root.classList.remove('theme-switching'); }, 280);
    try {
      const r = wg.setTheme ? await wg.setTheme(target) : { ok: false, theme: target };
      paintThemeSwitch((r && r.theme) || target);
      if (state.tab === 'stats') A.drawChart();
      const label = state.theme === 'light' ? '浅色' : '深色';
      if (r && r.persisted === false && r.reason === 'readonly') {
        toast(`已切换为${label}外观（只读模式，不保存默认设置）`);
      } else {
        toast(`已切换为${label}外观`, 'good');
      }
      return r;
    } catch (e) {
      toast('切换主题失败：' + String((e && e.message) || e), 'bad');
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* ---------------------------------------------------------------- 渲染 */

  function render() {
    const el = $('#content');
    if (!el) return;
    const allowKeep = !state.resetCompose;
    const focusId = (document.activeElement && document.activeElement.id) ? document.activeElement.id : null;
    const focusSel = focusId ? (document.activeElement.selectionStart || 0) : 0;
    const keepInput = (allowKeep && state.tab === 'todos' && $('#todo-input')) ? $('#todo-input').value : null;
    const keepDue = (allowKeep && state.tab === 'todos' && $('#todo-due')) ? $('#todo-due').value : null;
    const keepPrio = (allowKeep && state.tab === 'todos' && $('#todo-priority')) ? $('#todo-priority').value : null;
    const keepTag = (allowKeep && state.tab === 'todos' && $('#todo-tag')) ? $('#todo-tag').value : null;
    const keepUrg = (allowKeep && state.tab === 'todos' && $('#todo-urgent')) ? $('#todo-urgent').value : null;
    const keepRep = (allowKeep && state.tab === 'todos' && $('#todo-repeat')) ? $('#todo-repeat').value : null;

    const pageFn = A.pages[state.tab] || A.pages.about;
    el.innerHTML = pageFn();

    if (state.moveTodoId && !((state.todos && state.todos.todos) || []).some((x) => x.id === state.moveTodoId && !x.done_at)) {
      state.moveTodoId = null;
    }
    A.clearDragVisuals();

    if (state.lastRenderedTab !== state.tab) {
      el.classList.remove('page');
      void el.offsetWidth;
      el.classList.add('page');
      state.lastRenderedTab = state.tab;
    }
    renderDiag();
    paintPill();
    if (state.tab === 'focus') { A.paintTimerNow(); }
    if (state.tab === 'reminders') { A.paintCountdown(); paintQuiet(); }
    if (state.tab === 'stats') { A.drawChart(); }
    if (state.tab === 'about') { paintQuiet(); }
    if (state.resetCompose) { state.resetCompose = false; state.composeDraft = null; }
    if (state.tab === 'todos') {
      A.paintTodoFocusBtn();
      const cd = state.composeDraft || {};
      const vIn = keepInput !== null ? keepInput : (cd.input || '');
      const vDue = keepDue !== null ? keepDue : (cd.due || '');
      const vPrio = keepPrio !== null ? keepPrio : (cd.prio || '0');
      const vTag = keepTag !== null ? keepTag : (cd.tag || '');
      const vUrg = keepUrg !== null ? keepUrg : (cd.urg || '0');
      const vRep = keepRep !== null ? keepRep : (cd.rep || '');
      if (vIn) { const x = $('#todo-input'); if (x) x.value = vIn; }
      if (vDue) { const x = $('#todo-due'); if (x) x.value = vDue; }
      if (vPrio && vPrio !== '0') { const x = $('#todo-priority'); if (x) x.value = vPrio; }
      if (vTag) { const x = $('#todo-tag'); if (x) x.value = vTag; }
      if (vUrg && vUrg !== '0') { const x = $('#todo-urgent'); if (x) x.value = vUrg; }
      if (vRep) { const x = $('#todo-repeat'); if (x) x.value = vRep; }
      if (vIn) A.paintTodoPreview();
    }

    if (focusId) {
      const fe = document.getElementById(focusId);
      if (fe && typeof fe.focus === 'function') {
        fe.focus();
        if (typeof fe.setSelectionRange === 'function' && fe.type === 'text') {
          try { fe.setSelectionRange(focusSel, focusSel); } catch { /* ignore */ }
        }
      }
    }

    if (state.pendingScrollRestore === state.tab) {
      state.pendingScrollRestore = null;
      const rec = (state.scrollByTab || {})[state.tab];
      const sc = $('.main');
      if (sc) sc.scrollTop = (rec === null || rec === undefined) ? 0 : rec;
    }
    syncWindowStats();
  }

  /* ---------------------------------------------------------------- 事件委托 */

  function bindChrome() {
    $('#btn-min')?.addEventListener('click', () => wg.minimize());
    $('#btn-close')?.addEventListener('click', () => wg.close());

    $('#theme-switch')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-theme-opt]');
      if (b) setTheme(b.dataset.themeOpt);
    });

    $('#btn-fullscreen')?.addEventListener('click', async () => {
      try { await wg.toggleFullScreen(); } catch { /* 忽略 */ }
    });

    $('#btn-quiet')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = $('#quiet-menu');
      const open = menu.hidden;
      menu.hidden = !open;
      $('#btn-quiet').setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    $('#quiet-menu')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-quiet]');
      if (b) setQuiet(b.dataset.quiet);
    });

    document.addEventListener('click', (e) => {
      const menu = $('#quiet-menu');
      if (menu && !menu.hidden && !e.target.closest('.quiet-wrap')) {
        menu.hidden = true;
        $('#btn-quiet')?.setAttribute('aria-expanded', 'false');
      }
    });

    $('#status-pill')?.addEventListener('click', () => {
      const t = state.timer;
      if (t && (t.status === 'running' || t.status === 'paused')) setTab('focus');
      else setTab('reminders');
    });

    $('#nav')?.addEventListener('click', (e) => {
      const b = e.target.closest('.rail-item');
      if (b) setTab(b.dataset.tab);
    });
    $('#nav')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const b = e.target.closest('.rail-item');
        if (b) { e.preventDefault(); setTab(b.dataset.tab); }
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'F11') { e.preventDefault(); wg.toggleFullScreen(); return; }
      if (e.key === 'Escape') {
        if (state.tab === 'todos' && state.todoEditing && $('#todo-edit')) {
          e.preventDefault(); A.cancelEditTodo(); return;
        }
        if (state.moveTodoId) { e.preventDefault(); state.moveTodoId = null; A.renderTodosDynamic(); return; }
        const menu = $('#quiet-menu');
        if (menu && !menu.hidden) { menu.hidden = true; $('#btn-quiet')?.setAttribute('aria-expanded', 'false'); return; }
        wg.fullScreenState().then((s) => { if (s && s.fullscreen) wg.exitFullScreen(); }).catch(() => {});
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        setTheme(state.theme === 'light' ? 'dark' : 'light');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && /^[1-9]$/.test(e.key)) {
        const key = NAV[Number(e.key) - 1];
        if (key) {
          e.preventDefault();
          setTab(key.key);
          return;
        }
      }
      if (e.code === 'Space' && state.tab === 'focus') {
        const tag = (e.target && e.target.tagName) || '';
        if (['INPUT', 'TEXTAREA', 'BUTTON'].includes(tag)) return;
        e.preventDefault();
        A.onStartPause();
      }
    });

    $('#content')?.addEventListener('pointerdown', (e) => {
      state.dragDownEl = e.target;
    }, true);
    $('#content')?.addEventListener('dragstart', A.onMatrixDragStart);
    $('#content')?.addEventListener('dragend', A.onMatrixDragEnd);
    $('#content')?.addEventListener('dragover', A.onMatrixDragOver);
    $('#content')?.addEventListener('dragleave', (e) => {
      const grid = e.target && e.target.closest ? e.target.closest('.matrix-grid') : null;
      if (!grid) return;
      const to = e.relatedTarget;
      if (to && grid.contains(to)) return;
      Array.from($$('.matrix-cell.drop-over') || []).forEach((el) => el.classList.remove('drop-over'));
    });
    $('#content')?.addEventListener('drop', A.onMatrixDrop);

    ['dragenter', 'dragover', 'drop'].forEach((ev) => {
      document.addEventListener(ev, (e) => {
        const dt = e.dataTransfer;
        if (!dt) return;
        const types = Array.from(dt.types || []);
        if (types.includes('Files') || types.includes('text/uri-list')) {
          e.preventDefault();
          if (ev === 'drop' && !(e.target && e.target.closest && e.target.closest('.matrix-cell'))) {
            toast('不支持拖入文件', 'bad');
          }
        }
      }, { capture: false });
    });

    $('#content')?.addEventListener('click', (e) => {
      if (!state.moveTodoId) return;
      const inMenu = e.target && e.target.closest && e.target.closest('.move-menu');
      const onMoveBtn = e.target && e.target.closest && e.target.closest('[data-act="todo-move"]');
      if (!inMenu && !onMoveBtn) state.moveTodoId = null;
    }, true);

    $('#content')?.addEventListener('click', async (e) => {
      const bar = e.target.closest('[data-key]');
      const el = e.target.closest('[data-act]');
      if (el) {
        const act = el.dataset.act;
        if (act === 'start') return A.onStartPause();
        if (act === 'stop') return A.onStop();
        if (act === 'skip-break') {
          const r = await wg.skipBreak();
          if (!r.ok) { toast(r.message || '跳过失败', 'bad'); return; }
          if (r.status) state.timer = r.status;
          state.minutes = r.status && r.status.minutes ? r.status.minutes : state.minutes;
          render();
          return;
        }
        if (act === 'preset') {
          const t = state.timer;
          if (t && t.status !== 'idle') { toast('计时中不能改时长，先结束本轮。'); return; }
          state.minutes = Number(el.dataset.min) || 25;
          $$('.preset').forEach((p) => p.classList.toggle('active', Number(p.dataset.min) === state.minutes));
          return A.paintTimerNow();
        }
        if (act === 'task') return A.pickTask(el.dataset.id);
        if (act === 'task-new') return A.createTask();
        if (act === 'todo-add') return A.addTodo();
        if (act === 'todo-edit' || act === 'todo-open-edit') return A.startEditTodo(el.dataset.id);
        if (act === 'todo-save') return A.saveTodoEdit(el.dataset.id);
        if (act === 'todo-cancel') return A.cancelEditTodo();
        if (act === 'todo-toggle') return A.toggleTodo(el.dataset.id);
        if (act === 'todo-del') return A.removeTodo(el.dataset.id, el.dataset.title || '这条');
        if (act === 'todo-clear-done') return A.clearDoneTodos();
        if (act === 'todo-move') {
          state.moveTodoId = el.dataset.id;
          A.renderTodosDynamic();
          setTimeout(() => {
            const m = $('.move-menu');
            if (m && m.scrollIntoView) m.scrollIntoView({ block: 'center', behavior: 'smooth' });
            const first = m && m.querySelector('[data-act="todo-move-to"]:not([disabled])');
            if (first && first.focus) first.focus();
          }, 0);
          return;
        }
        if (act === 'todo-move-to') {
          const mid = state.moveTodoId;
          const toQ = el.dataset.q;
          state.moveTodoId = null;
          if (mid && toQ) A.moveTodoToQuadrant(mid, toQ);
          else A.renderTodosDynamic();
          return;
        }
        if (act === 'todo-move-cancel') { state.moveTodoId = null; A.renderTodosDynamic(); return; }
        if (act === 'todo-focus') return A.focusTodo(el.dataset.id, el.dataset.title || '这条');
        if (act === 'todo-filter') {
          const next = el.dataset.filter || 'all';
          if (next === state.todoFilter) return;
          state.moveTodoId = null;
          if (state.todoEditing) toast('未保存的修改已丢弃');
          state.todoFilter = next;
          state.todoEditing = null; state.todoEditDraft = ''; state.editDraftByTodo = {};
          return A.renderTodosDynamic();
        }
        if (act === 'todo-tag') {
          const nextTag = el.dataset.tag || null;
          if (nextTag === state.todoTag) return;
          if (state.todoEditing) toast('未保存的修改已丢弃');
          state.todoTag = nextTag;
          state.moveTodoId = null;
          state.todoEditing = null; state.todoEditDraft = ''; state.editDraftByTodo = {};
          return A.renderTodosDynamic();
        }
        if (act === 'go-stats') return setTab('stats');
        if (act === 'report' || act === 'template') return A.copyReport(act);
        if (act === 'period') return A.changePeriod(el.dataset.period);
        if (act === 'drill-back') return A.drillBack();
        if (act === 'drill-tip') {
          toast('只统计完成的专注（completed=1），中断的不算；按本地时区分日。');
          return;
        }
        if (act.startsWith('screen-') && typeof A.onScreenAction === 'function') {
          return A.onScreenAction(act, el);
        }
      }
      if (bar) A.onBarClick(bar.dataset.key);
    });

    $('#content')?.addEventListener('input', (e) => {
      if (e.target && /^todo-edit(-due|-prio|-tag|-notes|-urgent|-repeat)?$/.test(e.target.id || '')) {
        const id = state.todoEditing;
        if (id) {
          const snap = {
            todoId: id,
            title: ($('#todo-edit') || {}).value || '',
            due: ($('#todo-edit-due') || {}).value || '',
            priority: Number(($('#todo-edit-prio') || {}).value) || 0,
            tag: ($('#todo-edit-tag') || {}).value || '',
            notes: ($('#todo-edit-notes') || {}).value || '',
            urgent: !!($('#todo-edit-urgent') || {}).checked,
            repeat: ($('#todo-edit-repeat') || {}).value || '',
          };
          state.todoEditDraft = snap;
          state.editDraftByTodo = state.editDraftByTodo || {};
          state.editDraftByTodo[id] = snap;
        }
      }
      if (e.target && e.target.id === 'todo-input') A.paintTodoPreview();
      if (e.target && ['todo-due', 'todo-priority', 'todo-tag', 'todo-urgent', 'todo-repeat'].includes(e.target.id)) {
        state.composeTouched = state.composeTouched || {};
        const map = { 'todo-due': 'due', 'todo-priority': 'prio', 'todo-tag': 'tag', 'todo-urgent': 'urg', 'todo-repeat': 'rep' };
        state.composeTouched[map[e.target.id]] = true;
        A.paintTodoPreview();
      }
    });

    $('#content')?.addEventListener('toggle', (e) => {
      if (e.target && e.target.classList && e.target.classList.contains('todo-syntax')) {
        state.todoSyntaxOpen = e.target.open;
      }
    }, true);

    $('#content')?.addEventListener('change', (e) => {
      if (e.target && ['todo-due', 'todo-priority', 'todo-tag', 'todo-urgent', 'todo-repeat'].includes(e.target.id)) {
        state.composeTouched = state.composeTouched || {};
        const map = { 'todo-due': 'due', 'todo-priority': 'prio', 'todo-tag': 'tag', 'todo-urgent': 'urg', 'todo-repeat': 'rep' };
        state.composeTouched[map[e.target.id]] = true;
        A.paintTodoPreview();
      }
      if (state.tab === 'screen' && typeof A.onScreenChange === 'function') {
        A.onScreenChange(e.target);
      }
    });

    $('#content')?.addEventListener('mouseover', (e) => {
      if (typeof A.handleScreenHover === 'function') A.handleScreenHover(e);
    });
    $('#content')?.addEventListener('mouseout', (e) => {
      if (typeof A.handleScreenHoverOut === 'function') A.handleScreenHoverOut(e);
    });

    $('#content')?.addEventListener('keydown', (e) => {
      const li = e.target && e.target.classList && e.target.classList.contains('matrix-item') ? e.target : null;
      if (li && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        state.moveTodoId = li.dataset.todo;
        A.renderTodosDynamic();
        setTimeout(() => {
          const m = $('.move-menu');
          if (m && m.scrollIntoView) m.scrollIntoView({ block: 'center' });
          const first = m && m.querySelector('[data-act="todo-move-to"]:not([disabled])');
          if (first && first.focus) first.focus();
        }, 0);
        return;
      }
      if (e.key === 'Enter') {
        if (e.target && e.target.id === 'task-input') { e.preventDefault(); A.createTask(); }
        if (e.target && e.target.id === 'todo-input' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); A.addTodo(); }
        if (e.target && e.target.id === 'todo-edit' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); A.saveTodoEdit(state.todoEditing); }
        if (e.target && /^todo-edit-(due|prio|tag|notes|urgent|repeat)$/.test(e.target.id) && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); A.saveTodoEdit(state.todoEditing); }
        if (e.target && e.target.classList && e.target.classList.contains('bar-hit') && e.target.dataset.key) {
          A.onBarClick(e.target.dataset.key);
        }
      }
    });
  }

  /* ---------------------------------------------------------------- 全屏 & 启动 */

  function applyFullScreen(on) {
    document.body.classList.toggle('is-fullscreen', !!on);
    const enter = $('.ico-fs-enter');
    const exit = $('.ico-fs-exit');
    if (enter && exit) { enter.hidden = !!on; exit.hidden = !on; }
    $('#btn-fullscreen')?.setAttribute('title', on ? '退出全屏（F11 / Esc）' : '全屏（F11）');
    if (state.tab === 'stats') setTimeout(A.drawChart, 80);
  }

  async function boot() {
    bindChrome();
    buildRail();
    normalizeQuiet();
    paintQuiet();

    if (wg.onFullScreenChanged) {
      wg.onFullScreenChanged((payload) => applyFullScreen(!!(payload && payload.fullscreen)));
    }
    if (wg.onThemeChanged) {
      wg.onThemeChanged((payload) => { if (payload && payload.theme) paintThemeSwitch(payload.theme); });
    }
    wg.fullScreenState().then((s) => applyFullScreen(!!(s && s.fullscreen))).catch(() => {});

    if (wg.onCheckinChanged) {
      wg.onCheckinChanged((sum) => {
        if (sum) state.checkin = sum;
        if (state.tab === 'reminders' || state.tab === 'stats') render();
      });
    }
    if (wg.onTimerChanged) {
      wg.onTimerChanged((p) => {
        if (p && p.status) state.timer = p.status;
        paintPill();
        if (state.tab === 'focus') A.paintTimerNow();
        if (state.tab === 'todos') A.paintTodoFocusBtn();
      });
    }
    if (wg.onTimerDone) {
      wg.onTimerDone(async (info) => {
        await refreshTimer();
        await Promise.all([loadPomodoro(), loadRecent()]);
        if (state.tab === 'stats') await loadStats();
        toast(`${info.phase === 'focus' ? '专注' : '休息'}完成 · ${info.minutes} 分钟`
          + `${info.wrote ? '，已记入统计' : '（未开启写入，未记入统计）'}`, info.wrote ? 'good' : 'warn');
        if (state.tab === 'focus') render(); else paintRailFoot();
      });
    }
    if (wg.onUsageState) {
      wg.onUsageState((st) => {
        state.usageTracker = st;
        if (state.tab === 'screen' && typeof A.paintTrackerChip === 'function') A.paintTrackerChip(st);
      });
    }
    if (wg.onUsageUpdated) {
      let screenRefreshBusy = false;
      wg.onUsageUpdated(async (st) => {
        state.usageTracker = st;
        if (state.tab !== 'screen' || document.hidden || screenRefreshBusy || state.usageImporting) return;
        screenRefreshBusy = true;
        try {
          const histIsCurrent = !state.usageHistory || state.usageHistory.isCurrentPeriod;
          if (typeof A.loadScreenData === 'function') {
            await A.loadScreenData({ includeHistory: histIsCurrent });
            if (state.tab === 'screen' && typeof A.renderScreenDynamic === 'function') A.renderScreenDynamic();
          }
        } finally {
          screenRefreshBusy = false;
        }
      });
    }

    await loadAppInfo();
    paintThemeSwitch(state.appInfo && state.appInfo.theme);
    await Promise.all([
      loadReminders(), loadCheckin(), loadPomodoro(), loadTaskList(), loadTodos(), loadRecent(), refreshTimer(),
    ]);
    await loadAvailability();
    if (!state.timer || !state.timer.ok) {
      if (state.timer && state.timer.code === 'no_owner') {
        setTimeout(() => toast('计时器由另一个小督实例持有，本窗口只能看。'), 600);
      }
    }
    await loadStats();
    knownTodoDay = todoTodayLocal();
    knownCalDay = todayLocal();
    if (wg.onDayCheck) wg.onDayCheck(() => checkDayRollover());
    state.booted = true;
    setTab('focus');
    startClocks();
    window.addEventListener('resize', () => {
      if (state.tab === 'stats') A.drawChart();
    });
  }

  Object.assign(A, {
    setTab, loadReminders, loadPomodoro, loadTaskList, loadTodos, loadRecent,
    loadStats, refreshTimer, paintPill, paintThemeSwitch, setTheme, render, syncWindowStats,
    localDayOf, doneToday, checkDayRollover,
  });
  window.render = render;

  window.addEventListener('DOMContentLoaded', () => {
    boot().catch((e) => {
      console.error(e);
      const el = $('#content');
      if (el) el.innerHTML = `<div class="empty">界面启动失败：<b>${A.esc(e && e.message || e)}</b></div>`;
    });
  });

  /* ---------------------------------------------------------------- 自检/测试钩子 */

  window.__todoAction = async (action, arg) => {
    try {
      if (action === 'add') {
        const el = $('#todo-input'); if (el) el.value = arg.title || '';
        const d = $('#todo-due'); if (d) d.value = arg.due || '';
        const p = $('#todo-priority'); if (p) p.value = arg.priority != null ? String(arg.priority) : '0';
        const g = $('#todo-tag'); if (g) g.value = arg.tag || '';
        const u = $('#todo-urgent'); if (u) u.value = arg.urgent ? '1' : '0';
        state.composeTouched = {
          due: arg.due !== undefined, prio: arg.priority !== undefined,
          tag: arg.tag !== undefined, urg: arg.urgent !== undefined,
        };
        await A.addTodo();
        return { ok: true };
      }
      if (action === 'toggle') { await A.toggleTodo(arg); return { ok: true }; }
      if (action === 'remove') { await A.removeTodo(arg, 'x'); return { ok: true }; }
      if (action === 'clearDone') { await A.clearDoneTodos(); return { ok: true }; }
      if (action === 'focus') { await A.focusTodo(arg, 'x'); return { ok: true, tab: state.tab }; }
      if (action === 'filter') { state.todoFilter = arg; A.renderTodosDynamic(); return { ok: true }; }
      if (action === 'tag') { state.todoTag = arg || null; A.renderTodosDynamic(); return { ok: true }; }
      if (action === 'reload') { await loadTodos(); render(); return { ok: true }; }
      return { ok: false, code: 'unknown_action' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  async function __doSetTab(tab, period) {
    const alias = { pomodoro: 'focus', 'whale-timer': 'focus' };
    const key = alias[tab] || tab;
    if (key) await setTab(key, { silent: true });
    if (period && state.tab === 'stats' && state.period !== period) {
      state.period = period;
      state.scope = { month: null, day: null };
      await loadStats();
      render();
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { tab: state.tab, period: state.period };
  }

  window.__setTab = async (tab, period) => {
    try {
      return await __doSetTab(tab, period);
    } catch (e) {
      window.__setTabError = String((e && e.stack) || e);
      throw e;
    }
  };

  window.__probe = async (tab, period) => {
    if (tab) await window.__setTab(tab, period);
    const t = state.timer;
    return {
      tab: state.tab,
      theme: state.theme,
      period: state.period,
      scope: state.scope,
      view: state.view ? {
        level: state.view.level,
        bucketMode: state.view.bucketMode,
        totalPomodoros: state.view.totalPomodoros,
        totalMinutes: state.view.totalMinutes,
        bars: (state.view.bars || []).length,
        slices: (state.view.taskSlices || []).length,
      } : null,
      timer: t ? {
        status: t.status,
        phase: t.phase,
        remainingMs: A.timerLeft(),
        durationMs: t.durationMs,
        writable: t.writable,
      } : null,
      reminders: state.reminders ? state.reminders.length : null,
      next: state.next ? { time: state.next.time, tomorrow: state.next.tomorrow } : null,
      todos: state.todos ? {
        total: (state.todos.todos || []).length,
        shown: (document.querySelectorAll('.todo-row') || []).length,
        counts: state.todos.counts,
        tags: state.todos.tags,
        writable: state.todos.writable,
        filter: state.todoFilter,
        tag: state.todoTag,
        rows: (state.todos.todos || []).slice(0, 12).map((x) => ({
          id: x.id, title: x.title, done: !!x.done_at, due: x.due_date,
          priority: x.priority, tag: x.tag,
        })),
      } : null,
      text: (($('#content') || {}).innerText || '').slice(0, 500),
      jsResult: window.__jsResult || null,
      stepError: window.__stepErr || null,
    };
  };

  syncWindowStats();
})();

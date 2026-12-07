'use strict';

(() => {
  const A = window.WGApp;
  const { wg, $, $$, esc, pad2, clockOf, dateBadge, state, toast } = A;

  const RING_R = 146;
  const RING_C = 2 * Math.PI * RING_R;

  function timerLeft() {
    const t = state.timer;
    if (!t) return 0;
    if (t.status === 'running' && t.targetEndAt) return Math.max(0, t.targetEndAt - Date.now());
    return Math.max(0, Number(t.remainingMs) || 0);
  }

  function paintTimerNow() {
    const t = state.timer;
    const stageEl = $('.stage');
    if (stageEl) stageEl.classList.toggle('is-running', !!(t && t.status === 'running'));
    const timeEl = $('#ring-time');
    if (!timeEl) return;
    const left = timerLeft();
    const duration = (t && t.durationMs) || state.minutes * 60000;
    const frac = duration > 0 ? Math.min(1, Math.max(0, 1 - left / duration)) : 0;

    timeEl.textContent = clockOf(left);

    const phaseEl = $('#ring-phase');
    if (phaseEl) {
      phaseEl.textContent = !t || t.status === 'idle'
        ? (t && t.phase === 'focus' ? '本轮专注' : t && t.phase === 'shortBreak' ? '短休息' : t && t.phase === 'longBreak' ? '长休息' : '本轮专注')
        : t.status === 'paused' ? '已暂停' : (t.phase === 'focus' ? '专注中' : '休息中');
    }

    const arc = $('#ring-progress');
    if (arc) {
      arc.setAttribute('stroke-dasharray', RING_C.toFixed(2));
      arc.setAttribute('stroke-dashoffset', (RING_C * (1 - frac)).toFixed(2));
    }
    const head = $('#ring-head');
    if (head) {
      const a = (-90 + 360 * frac) * Math.PI / 180;
      head.setAttribute('cx', (160 + RING_R * Math.cos(a)).toFixed(2));
      head.setAttribute('cy', (160 + RING_R * Math.sin(a)).toFixed(2));
      head.style.opacity = frac > 0.001 ? '1' : '.35';
    }

    const btn = $('#btn-start');
    if (btn) {
      const phase = t ? t.phase : 'focus';
      btn.textContent = !t || t.status === 'idle'
        ? (phase === 'focus' ? '开始专注' : '开始休息')
        : t.status === 'paused' ? '继续' : '暂停';
      btn.classList.toggle('primary', true);
    }
    const stop = $('#btn-stop');
    if (stop) stop.hidden = !t || (t.status !== 'running' && t.status !== 'paused');

    const presets = $('#preset-row');
    if (presets) presets.hidden = !!t && t.phase !== 'focus';
    $$('.preset', presets || document).forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.min) === Number(state.minutes));
      el.disabled = !!t && t.status !== 'idle';
    });

    const note = $('#stage-note');
    if (note) {
      if (t && t.status === 'running') {
        note.innerHTML = `计时在托盘里继续，切走窗口也不会停。<span class="gold">今日 ${(t.today && t.today.pomodoros) || 0} 个番茄</span>`;
      } else if (t && !t.writable) {
        note.innerHTML = '真库只读：这一轮计时不会写进统计（重启用 <b>--allow-real-write</b> 才落库）';
      } else {
        note.textContent = '计时在托盘里继续；点托盘图标只弹菜单，不会把窗口拽到前台。';
      }
    }
  }

  async function onStartPause() {
    const t = state.timer;
    if (!t || t.code === 'no_owner') {
      toast((t && t.message) || '计时器暂不可用（可能由另一个实例持有）', 'bad');
      return;
    }
    if (t.status === 'running') {
      const r = await wg.pauseTimer();
      if (!r.ok) toast(r.message || '暂停失败', 'bad');
      else if (r.status) state.timer = r.status;
    } else if (t.status === 'paused') {
      const r = await wg.resumeTimer();
      if (!r.ok) toast(r.message || '继续失败', 'bad');
      else if (r.status) state.timer = r.status;
    } else {
      const opts = t.phase === 'focus' ? { minutes: state.minutes } : { phase: t.phase };
      const selected = (state.taskList && state.taskList.selectedTaskId) || null;
      if (t.phase === 'focus') opts.taskId = selected;
      const r = await wg.startTimer(opts);
      if (!r.ok) toast(r.message || '开始失败', 'bad');
      else if (r.status) state.timer = r.status;
      if (r.ok && r.status && !r.persisted && r.status.writable === false) {
        toast('计时已开始，但真库只读，本轮不会记入统计', 'warn');
      }
    }
    paintTimerNow();
    A.paintPill();
  }

  async function onStop() {
    const r = await wg.stopTimer();
    if (!r.ok) { toast(r.message || '结束失败', 'bad'); return; }
    if (r.status) state.timer = r.status;
    toast(r.recorded ? '本轮已结束（中断记录已保存，不计入统计）' : '本轮已结束', 'good');
    paintTimerNow();
    await Promise.all([A.loadPomodoro(), A.loadRecent()]);
    if (state.tab === 'focus') A.render();
  }

  async function pickTask(id) {
    if (state.timer && (state.timer.status === 'running' || state.timer.status === 'paused')) {
      toast('计时中不能换任务，先结束本轮。');
      return;
    }
    const cur = state.taskList && state.taskList.selectedTaskId;
    const next = cur === id ? null : id;
    const r = await wg.taskSelect(next);
    if (!r.ok) { toast(r.message || '选中失败', 'bad'); return; }
    await A.loadTaskList();
    if (state.tab === 'focus') A.render();
  }

  async function createTask() {
    const input = $('#task-input');
    if (!input) return;
    const raw = String(input.value || '').trim();
    if (!raw) { toast('先写一个任务名。'); input.focus(); return; }
    let r = await wg.taskCreate(raw, {});
    if (r && r.ok === false && r.code === 'duplicate') {
      const yes = window.confirm(`${r.message}\n\n仍要用这个名字新建吗？`);
      if (!yes) return;
      r = await wg.taskCreate(raw, { confirmDuplicate: true });
    }
    if (!r || !r.ok) { toast((r && (r.message || r.code)) || '新建失败', 'bad'); return; }
    input.value = '';
    await wg.taskSelect(r.id);
    await Promise.all([A.loadTaskList(), A.loadPomodoro()]);
    toast(`已新建「${r.title}」并选中`, 'good');
    if (state.tab === 'focus') A.render();
  }

  function focusSideHtml() {
    const today = (state.pomo && state.pomo.today) || { pomodoros: 0, minutes: 0, completedTasks: 0 };
    const tl = state.taskList || { tasks: [], selectedTaskId: null, writable: false };
    const allTasks = tl.tasks || [];
    const seenTitle = new Set();
    const tasks = [];
    for (const x of allTasks) {
      if (seenTitle.has(x.title)) continue;
      const sameNameSelected = allTasks.some((y) => y.title === x.title && y.id === tl.selectedTaskId);
      if (sameNameSelected && x.id !== tl.selectedTaskId) continue;
      seenTitle.add(x.title);
      tasks.push(x);
      if (tasks.length >= 8) break;
    }
    const selected = tl.selectedTaskId;

    const chips = tasks.length
      ? tasks.map((x) => `<button class="task-chip${x.id === selected ? ' selected' : ''}" type="button"
          data-act="task" data-id="${esc(x.id)}" title="${esc(x.title)}">${esc(x.title)}</button>`).join('')
      : '<span class="faint" style="font-size:12px">还没有任务，先在下面新建一个。</span>';

    const rows = (state.recent && state.recent.rows) || [];
    const recent = rows.length
      ? rows.map((r) => {
        const d = new Date(r.startedAt);
        return `<div class="recent-row">
          <span class="r-when">${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}</span>
          <span class="r-task">${esc(r.taskTitle)}</span>
          <span class="r-min"><b>${r.minutes}</b> 分</span>
        </div>`;
      }).join('')
      : '<div class="empty" style="padding:12px 2px">还没有完成的专注记录。<br>完成一轮后，这里和统计页都会出现它。</div>';

    const writable = tl.writable !== false;
    return `
      <div class="today-trio" aria-label="今日专注">
        <div class="trio-cell"><div class="trio-num">${today.pomodoros || 0}</div><div class="trio-label">今日番茄</div></div>
        <div class="trio-cell accent"><div class="trio-num">${today.minutes || 0}</div><div class="trio-label">专注分钟</div></div>
        <div class="trio-cell"><div class="trio-num">${today.completedTasks || 0}</div><div class="trio-label">完成任务</div></div>
      </div>

      <section class="side-panel">
        <div class="side-head">
          <h2>任务</h2>
          <span class="faint" style="font-size:10.5px">${writable ? '选中后下一轮记在它名下' : '真库只读，选择不落库'}</span>
        </div>
        <div class="task-chips">${chips}</div>
        <div class="task-new">
          <input id="task-input" type="text" maxlength="40" placeholder="新任务名（最多 40 字）" autocomplete="off" />
          <button class="btn small" type="button" data-act="task-new">新建</button>
        </div>
        ${state.taskErr ? `<div class="inline-msg bad">${esc(state.taskErr)}</div>` : ''}
      </section>

      <section class="side-panel">
        <div class="side-head">
          <h2>最近专注</h2>
          <button class="side-act" type="button" data-act="go-stats">看统计</button>
        </div>
        <div class="recent-list">${recent}</div>
      </section>`;
  }

  function pageFocus() {
    const t = state.timer || {};
    const phase = t.phase || 'focus';
    const phaseLabel = phase === 'focus' ? '本轮专注' : phase === 'shortBreak' ? '短休息' : '长休息';
    const selected = state.taskList && state.taskList.selectedTaskId;
    const picked = selected && state.taskList.tasks.find((x) => x.id === selected);
    const taskLine = picked
      ? `<span class="dot"></span>${esc(picked.title)}`
      : `<span class="dot"></span>未选择任务`;

    const presets = [15, 25, 45, 60].map((m) => `
      <button class="preset${Number(state.minutes) === m ? ' active' : ''}" type="button"
              data-act="preset" data-min="${m}" ${t && t.status !== 'idle' ? 'disabled' : ''}>${m}</button>`).join('');

    return `
      <div class="page-head">
        <div>
          <h1>专注</h1>
          <p class="page-sub">把注意力放在一件事上，到点会有托盘通知。</p>
        </div>
        <div class="date-badge">${esc(dateBadge())}</div>
      </div>

      <div class="focus-grid">
        <section class="stage${t && t.status === 'running' ? ' is-running' : ''}">
          <img class="stage-mascot" src="assets/whale-girl-rest.png" alt="" aria-hidden="true" />
          <div class="ring-wrap">
            <svg class="ring" viewBox="0 0 320 320" aria-hidden="true">
              <defs>
                <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stop-color="#8BE3FF" />
                  <stop offset="50%" stop-color="#4FC3DF" />
                  <stop offset="100%" stop-color="#E2B962" />
                </linearGradient>
              </defs>
              <circle class="ring-track" cx="160" cy="160" r="${RING_R}" />
              <circle class="ring-progress" id="ring-progress" cx="160" cy="160" r="${RING_R}"
                      transform="rotate(-90 160 160)" stroke-dasharray="${RING_C.toFixed(2)}"
                      stroke-dashoffset="${RING_C.toFixed(2)}" />
              <circle class="ring-head" id="ring-head" cx="160" cy="14" r="4.4" />
            </svg>
            <div class="ring-center">
              <div class="ring-phase" id="ring-phase">${phaseLabel}</div>
              <div class="ring-time" id="ring-time">${clockOf(t.status === 'running' || t.status === 'paused' ? (t.status === 'running' ? Math.max(0, (t.targetEndAt || 0) - Date.now()) : t.remainingMs) : (t.durationMs || state.minutes * 60000))}</div>
              <div class="ring-task${picked ? '' : ' unset'}" id="ring-task">${taskLine}</div>
            </div>
          </div>

          <div class="preset-row" id="preset-row" ${phase !== 'focus' ? 'hidden' : ''}>${presets}</div>

          <div class="controls">
            <button class="btn primary" id="btn-start" type="button" data-act="start">${t.status === 'running' ? '暂停' : t.status === 'paused' ? '继续' : phase === 'focus' ? '开始专注' : '开始休息'}</button>
            <button class="btn ghost" id="btn-stop" type="button" data-act="stop" ${t.status === 'running' || t.status === 'paused' ? '' : 'hidden'}>结束本轮</button>
            ${t.status === 'idle' && phase !== 'focus' ? '<button class="btn ghost" type="button" data-act="skip-break">跳过休息</button>' : ''}
          </div>
          <p class="stage-note" id="stage-note">计时在托盘里继续；点托盘图标只弹菜单，不会把窗口拽到前台。</p>
        </section>

        <aside class="focus-side">
          ${focusSideHtml()}
        </aside>
      </div>`;
  }

  A.timerLeft = timerLeft;
  A.paintTimerNow = paintTimerNow;
  A.onStartPause = onStartPause;
  A.onStop = onStop;
  A.pickTask = pickTask;
  A.createTask = createTask;
  A.pages.focus = pageFocus;
})();

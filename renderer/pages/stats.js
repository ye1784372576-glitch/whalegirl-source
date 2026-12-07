'use strict';

(() => {
  const A = window.WGApp;
  const { $, esc, todayLocal, PERIOD_LABEL, state } = A;

  function pickDefaultPeriod(avail) {
    if (!avail) return 'month';
    const order = ['month', 'week', 'today', 'all'];
    return order.find((p) => avail[p]) || 'month';
  }

  function adoptBootDrill() {
    if (state.bootDrillApplied) return;
    const bd = window.__BOOT_DRILL;
    if (!bd || (!bd.month && !bd.day)) return;
    state.scope = { month: bd.month || null, day: bd.day || null };
    state.bootDrillApplied = true;
  }

  function pageStats() {
    const v = state.view;
    const avail = state.availability || { today: true, week: true, month: true, year: true, all: true };
    const chips = Object.keys(PERIOD_LABEL).map((p) => {
      const has = avail[p] !== false;
      return `<button class="period-chip${state.period === p ? ' active' : ''}" type="button"
        data-act="period" data-period="${p}" ${has ? '' : 'disabled'}>${PERIOD_LABEL[p]}</button>`;
    }).join('');

    if (!v) {
      return `<div class="page-head"><div><h1>统计</h1><p class="page-sub">只统计完成的专注。</p></div></div>
        <div class="period-row">${chips}</div><div class="empty">正在读取…</div>`;
    }

    const slices = v.taskSlices || [];
    const maxSlice = slices.reduce((a, s) => Math.max(a, s.minutes), 0) || 1;
    const bd = slices.length ? slices.map((s, i) => `
      <div class="bd-row${i === 0 ? ' top' : ''}">
        <div class="bd-top"><span class="bd-name">${esc(s.name)}</span><span class="bd-val">${s.minutes} 分 · ${s.pomodoros} 次</span></div>
        <div class="bd-track"><div class="bd-fill" style="width:${Math.max(3, (s.minutes / maxSlice) * 100).toFixed(1)}%"></div></div>
      </div>`).join('')
      : '<div class="bd-empty">这个范围里还没有完成的专注。</div>';

    const back = v.canGoBack
      ? `<button class="back" type="button" data-act="drill-back">‹ 上一级</button>`
      : '';
    const clickableHint = (v.bars || []).some((b) => b.clickable)
      ? `<div class="drill-note">点任意一根有数的柱子，可以看<b>${v.bucketMode === 'month' ? '当月每天' : '那一天的明细'}</b>。<span class="link" data-act="drill-tip">统计口径</span></div>`
      : '';

    const checkin = state.checkin;
    const rate = checkin && checkin.rate ? checkin.rate : null;
    const checkinStrip = checkin ? `<div class="checkin-strip">
        <span>汇报打卡：连续 <b class="gold">${checkin.days}</b> 天</span>
        <span>${checkin.todayDone ? '今天已打卡' : '今天还没打卡'}</span>
        ${rate ? `<span>近 30 天 ${rate.pct}%</span>` : ''}
        ${checkin.readonly ? '<span class="ro">真库只读：打卡不会落库</span>' : '<span class="ro">点弹窗「开始计时并关闭」算打卡</span>'}
      </div>` : '';

    const isTaskView = v.bucketMode === 'task';
    const caption = String(v.caption || v.bucketLabel || '专注').replace('（点柱子看当月每天）', '');
    const chartPanel = isTaskView ? '' : `
        <section class="panel chart-panel">
          <div class="chart-head">
            <h2>${esc(caption)}</h2>
            <span class="cap">${v.peak && v.peak.value > 0 ? `峰值 ${v.peak.value} 分` : '暂无数据'}</span>
            ${back}
          </div>
          <div id="chart-area"></div>
        </section>`;
    const breakdownPanel = `
        <section class="panel breakdown-panel${isTaskView ? ' wide' : ''}">
          <div class="chart-head">
            <h2>${isTaskView ? esc(v.caption || '按任务分配') : '任务分配'}</h2>
            <span class="cap">按任务名聚合 · ${v.totalMinutes} 分钟</span>
            ${isTaskView ? back : ''}
          </div>
          <div class="bd-list">${bd}</div>
        </section>`;

    return `
      <div class="page-head">
        <div>
          <h1>统计</h1>
          <p class="page-sub">只算完成的专注；中断的不计入。按任务名聚合。</p>
        </div>
        <div class="head-side"><div class="period-row">${chips}</div></div>
      </div>

      <div class="stat-row">
        <div class="stat-cell"><div class="stat-num">${v.totalPomodoros}</div><div class="stat-label">专注次数</div></div>
        <div class="stat-cell gold"><div class="stat-num">${v.totalMinutes}</div><div class="stat-label">专注分钟</div></div>
        <div class="stat-cell"><div class="stat-num">${v.completedTasks}</div><div class="stat-label">完成任务</div></div>
        <div class="stat-cell" style="margin-left:auto;padding-right:0;border-left:0">
          <div class="stat-label">范围</div>
          <div class="stat-num" style="font-size:15px;font-weight:400;color:var(--muted)">${esc(v.rangeLabel || '')}</div>
        </div>
      </div>

      ${isTaskView
        ? breakdownPanel
        : `<div class="stats-grid">${chartPanel}${breakdownPanel}</div>`}
      ${clickableHint}
      ${checkinStrip}
      <p class="page-foot">
        口径：只统计 <b>phase=focus 且 completed=1</b> 的会话；分钟取真实经过时间（按时区 UTC+8 分日）。
      </p>`;
  }

  function drawChart() {
    const host = $('#chart-area');
    if (!host) return;
    const v = state.view;
    if (!v) { host.innerHTML = ''; return; }
    const bars = v.bars || [];
    if (!bars.length || !bars.some((b) => b.value > 0)) {
      host.innerHTML = `<div class="chart-empty"><span>这个范围还没有完成的专注</span>
        <span class="faint" style="font-size:11px">完成一轮专注后，这里会出现柱子</span></div>`;
      return;
    }

    const W = Math.max(320, host.clientWidth || 600);
    const H = Math.max(200, Math.round(host.clientHeight || 232));
    const padL = 34; const padR = 8; const padT = 12; const padB = 26;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const rawMax = Math.max(...bars.map((b) => b.value), 20);
    const niceMax = Math.ceil(rawMax / 30) * 30;
    const n = bars.length;
    const slot = Math.min(innerW / n, 96);
    const startX = padL + (innerW - slot * n) / 2;
    const bw = Math.max(4, Math.min(26, slot * 0.56));
    const today = todayLocal();

    const y = (val) => padT + innerH - (val / niceMax) * innerH;
    const gridVals = [0, niceMax / 2, niceMax];
    const grid = gridVals.map((g) => `
      <line class="chart-grid-line" x1="${padL}" y1="${y(g).toFixed(1)}" x2="${W - padR}" y2="${y(g).toFixed(1)}"
            stroke-width="1" ${g === 0 ? '' : 'stroke-dasharray="3 4"'} />
      <text class="chart-axis-text" x="${padL - 7}" y="${(y(g) + 3.5).toFixed(1)}" text-anchor="end"
            font-size="11">${Math.round(g)}</text>`).join('');

    const labelEvery = Math.max(1, Math.ceil(n / (n <= 8 ? n : 8)));
    const barEls = bars.map((b, i) => {
      const bx = startX + slot * i + (slot - bw) / 2;
      const bh = b.value > 0 ? Math.max(3, (b.value / niceMax) * innerH) : 0;
      const by = padT + innerH - bh;
      const isToday = b.key === today;
      const opacity = b.value > 0 ? (isToday ? '.94' : '.76') : '0';
      const showLabel = i % labelEvery === 0 || i === n - 1;
      const label = v.bucketMode === 'month' ? `${Number(String(b.key).slice(5, 7))} 月` : `${Number(String(b.key).slice(5, 7))}/${Number(String(b.key).slice(8, 10))}`;
      return `
        <g class="bar-hit${b.clickable ? ' clickable' : ''}" data-key="${esc(b.key)}" ${b.clickable ? `tabindex="0" role="button" aria-label="${esc(label)} ${b.value} 分钟"` : ''}>
          <rect x="${(startX + slot * i).toFixed(1)}" y="${padT}" width="${slot.toFixed(1)}" height="${innerH}" fill="transparent" />
          <rect class="bar-fill${isToday ? ' today' : ''}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}"
                rx="${Math.min(4, bw / 2)}" opacity="${opacity}" />
          ${b.value > 0 ? `<title>${esc(label)} · ${b.value} 分钟</title>` : ''}
          ${showLabel ? `<text class="chart-axis-text" x="${(startX + slot * i + slot / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle"
                font-size="11">${label}</text>` : ''}
        </g>`;
    }).join('');

    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(v.caption || '专注统计图')}">${grid}${barEls}</svg>`;
  }

  async function onBarClick(key) {
    const v = state.view;
    if (!v || !key) return;
    const bar = (v.bars || []).find((b) => b.key === key);
    if (!bar || !bar.clickable) return;
    if (v.bucketMode === 'month') state.scope.month = key;
    else if (v.bucketMode === 'day') state.scope.day = key;
    await A.loadStats();
    A.render();
  }

  async function drillBack() {
    const s = state.scope;
    if (s.day) state.scope.day = null;
    else if (s.month) state.scope.month = null;
    await A.loadStats();
    A.render();
  }

  async function changePeriod(p) {
    if (!p || state.period === p) return;
    state.period = p;
    state.scope = { month: null, day: null };
    await A.loadStats();
    A.render();
  }

  A.pickDefaultPeriod = pickDefaultPeriod;
  A.adoptBootDrill = adoptBootDrill;
  A.drawChart = drawChart;
  A.onBarClick = onBarClick;
  A.drillBack = drillBack;
  A.changePeriod = changePeriod;
  A.pages.stats = pageStats;
})();

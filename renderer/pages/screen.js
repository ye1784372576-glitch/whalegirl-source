'use strict';

(() => {
  const A = window.WGApp;
  const { wg, $, $$, esc, pad2, todayLocal, state, toast } = A;

  const REST_COLOR = '#7A8D9E';

  function formatDuration(totalSeconds) {
    const s = Math.max(0, Number(totalSeconds) || 0);
    if (s < 1) return '0 秒';
    if (s < 60) return `${Math.round(s)} 秒`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      const remS = Math.floor(s % 60);
      return remS > 0 ? `${m} 分 ${remS} 秒` : `${m} 分钟`;
    }
    const h = Math.floor(s / 3600);
    const remM = Math.floor((s % 3600) / 60);
    return remM > 0 ? `${h} 小时 ${remM} 分钟` : `${h} 小时`;
  }

  function formatShort(totalSeconds) {
    const s = Math.max(0, Number(totalSeconds) || 0);
    if (s < 60) return `${Math.round(s)}s`;
    if (s < 3600) return `${Math.round(s / 60)}m`;
    const h = s / 3600;
    return h >= 10 ? `${h.toFixed(0)}h` : `${h.toFixed(1)}h`;
  }

  function formatMinute(m) {
    if (m >= 1440) return '24:00';
    return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
  }

  function addDaysLocal(dayStr, delta) {
    const [y, m, d] = String(dayStr).split('-').map(Number);
    const dt = new Date(y, m - 1, d + delta);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function addMonthsLocal(dayStr, delta) {
    const [y, m] = String(dayStr).split('-').map(Number);
    const dt = new Date(y, m - 1 + delta, 1);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-01`;
  }

  async function loadScreenData({ includeHistory = true, includeSources = false } = {}) {
    if (!wg.usageOverview) {
      state.usageErr = '当前版本不支持用机统计接口。';
      return;
    }
    try {
      const tasks = [wg.usageOverview()];
      if (includeHistory && wg.usageHistory) {
        tasks.push(wg.usageHistory({
          mode: state.usageHistMode || 'day',
          anchorDate: state.usageHistDate || todayLocal(),
        }));
      }
      if ((includeSources || !state.usageSources) && wg.usageDetectSources) {
        tasks.push(wg.usageDetectSources());
      }
      const res = await Promise.all(tasks);
      const ov = res[0];
      if (ov && ov.ok) {
        state.usage = ov;
        state.usageTracker = ov.tracker || state.usageTracker;
        state.usageErr = null;
      } else {
        state.usageErr = (ov && ov.message) || '用机数据读取失败';
      }
      let idx = 1;
      if (includeHistory && wg.usageHistory) {
        const hist = res[idx++];
        if (hist && hist.ok) state.usageHistory = hist;
      }
      if ((includeSources || !state.usageSources) && wg.usageDetectSources) {
        const src = res[idx++];
        if (src && src.ok) state.usageSources = src.sources || {};
      }
    } catch (e) {
      state.usageErr = String((e && e.message) || e);
    }
  }

  async function loadScreenHistoryOnly() {
    if (!wg.usageHistory) return;
    try {
      const h = await wg.usageHistory({
        mode: state.usageHistMode || 'day',
        anchorDate: state.usageHistDate || todayLocal(),
      });
      if (h && h.ok) state.usageHistory = h;
    } catch { /* ignore */ }
  }

  function buildPieSlices(ov) {
    if (!ov) return [];
    if (state.usagePieMode === 'category') {
      const cats = ov.categories || [];
      const total = cats.reduce((a, c) => a + c.totalSeconds, 0) || 0;
      return cats.filter((c) => c.totalSeconds > 0).map((c) => ({
        key: `cat:${c.category}`,
        name: c.label,
        seconds: c.totalSeconds,
        percent: total > 0 ? Math.round((c.totalSeconds / total) * 1000) / 10 : 0,
        color: c.color,
      }));
    }

    const apps = ov.apps || [];
    const total = apps.reduce((a, x) => a + x.totalSeconds, 0) || 0;
    const maxSlices = 7;
    if (apps.length <= maxSlices + 1) {
      return apps.map((a) => ({
        key: `app:${a.appName}`,
        name: a.appName,
        seconds: a.totalSeconds,
        percent: total > 0 ? Math.round((a.totalSeconds / total) * 1000) / 10 : 0,
        color: a.color,
      }));
    }
    const head = apps.slice(0, maxSlices).map((a) => ({
      key: `app:${a.appName}`,
      name: a.appName,
      seconds: a.totalSeconds,
      percent: total > 0 ? Math.round((a.totalSeconds / total) * 1000) / 10 : 0,
      color: a.color,
    }));
    const restSec = apps.slice(maxSlices).reduce((a, x) => a + x.totalSeconds, 0);
    if (restSec > 0) {
      head.push({
        key: '__rest__',
        name: `其他 ${apps.length - maxSlices} 个`,
        seconds: restSec,
        percent: total > 0 ? Math.round((restSec / total) * 1000) / 10 : 0,
        color: REST_COLOR,
      });
    }
    return head;
  }

  function donutSvg(slices, totalSeconds) {
    if (!slices.length || totalSeconds <= 0) {
      return `<div class="screen-empty"><span>今天还没有记录</span>
        <span class="faint" style="font-size:11.5px">切去其他窗口活动一会儿，或先从历史导入已有记录</span></div>`;
    }
    const R = 74;
    const C = 2 * Math.PI * R;
    const cx = 100;
    const cy = 100;
    let offset = 0;

    const paths = slices.map((s, idx) => {
      const frac = Math.max(0.002, s.seconds / totalSeconds);
      const len = frac * C;
      const dashOffset = -offset;
      offset += len;
      return `<circle class="donut-seg" cx="${cx}" cy="${cy}" r="${R}"
        fill="none" stroke="${esc(s.color)}" stroke-width="24"
        stroke-dasharray="${len.toFixed(2)} ${C.toFixed(2)}"
        stroke-dashoffset="${dashOffset.toFixed(2)}"
        transform="rotate(-90 ${cx} ${cy})"
        data-slice-idx="${idx}" data-slice-name="${esc(s.name)}"
        data-slice-dur="${esc(formatDuration(s.seconds))}"
        data-slice-pct="${s.percent.toFixed(1)}%">
        <title>${esc(s.name)} · ${esc(formatDuration(s.seconds))} (${s.percent.toFixed(1)}%)</title>
      </circle>`;
    }).join('');

    const legend = slices.map((s, idx) => `
      <div class="donut-leg-row" data-slice-idx="${idx}"
           data-slice-name="${esc(s.name)}"
           data-slice-dur="${esc(formatDuration(s.seconds))}"
           data-slice-pct="${s.percent.toFixed(1)}%">
        <span class="app-swatch" style="background:${esc(s.color)}"></span>
        <span class="leg-name" title="${esc(s.name)}">${esc(s.name)}</span>
        <span class="leg-dur">${esc(formatShort(s.seconds))}</span>
        <span class="leg-pct">${s.percent.toFixed(0)}%</span>
      </div>`).join('');

    return `
      <div class="donut-wrap">
        <div class="donut-svg-box">
          <svg viewBox="0 0 200 200" class="donut-svg" role="img" aria-label="今日用机占比图">
            <circle cx="${cx}" cy="${cy}" r="${R}" fill="none" class="donut-track" stroke-width="24" />
            ${paths}
          </svg>
          <div class="donut-center" id="donut-center">
            <div class="dc-num">${esc(formatShort(totalSeconds))}</div>
            <div class="dc-sub">今日累计</div>
          </div>
        </div>
        <div class="donut-legend">${legend}</div>
      </div>`;
  }

  function timelineHtml(tl, targetPrefix = 'main') {
    if (!tl || !tl.segments || !tl.segments.length || tl.firstMinute < 0) {
      return {
        summary: '还没有时间线记录',
        body: '<div class="tl-empty">这一天还没有分钟级轨迹记录</div>',
      };
    }
    const summary = `在线 ${formatDuration(tl.onlineSeconds)} · 活跃 ${formatDuration(tl.activeSeconds)} · 离开 ${formatDuration(tl.idleSeconds)}`;
    const segs = tl.segments.map((seg) => {
      const leftPct = (seg.startMinute / 1440) * 100;
      const widthPct = Math.max(0.18, (seg.minutes / 1440) * 100);
      const durText = formatDuration(seg.minutes * 60);
      const rangeText = `${formatMinute(seg.startMinute)} – ${formatMinute(seg.endMinute + 1)}`;
      const label = seg.isIdleGap ? '离开 / 空闲' : seg.appName;
      const cls = seg.isIdleGap ? 'tl-seg idle' : 'tl-seg';
      const bg = seg.isIdleGap ? '' : `background:${esc(seg.color)};`;
      return `<div class="${cls}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;${bg}"
        data-tl-target="${esc(targetPrefix)}"
        data-tl-text="${esc(`${rangeText} · ${label} · ${durText}`)}"
        title="${esc(`${rangeText}  ${label}（${durText}）`)}"></div>`;
    }).join('');

    const ticks = [0, 6, 12, 18, 24].map((h) => `<span>${h}:00</span>`).join('');
    return {
      summary,
      body: `
        <div class="tl-bar" role="img" aria-label="24小时用机时间线">${segs}</div>
        <div class="tl-axis">${ticks}</div>
        <div class="tl-readout" id="tl-readout-${esc(targetPrefix)}">将鼠标悬停在色块上查看详细时段与停留应用</div>`,
    };
  }

  function trendChartHtml(trend) {
    if (!trend || !trend.length || !trend.some((d) => d.totalSeconds > 0)) {
      return '<div class="screen-empty" style="min-height:150px"><span>近 7 天暂无用机记录</span></div>';
    }
    const W = 680;
    const H = 168;
    const padL = 38;
    const padR = 10;
    const padT = 18;
    const padB = 26;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const maxSec = Math.max(...trend.map((d) => d.totalSeconds), 1800);
    const niceStep = maxSec <= 3600 ? 1800 : maxSec <= 14400 ? 3600 : 7200;
    const niceMax = Math.ceil((maxSec * 1.15) / niceStep) * niceStep;

    const n = trend.length;
    const slot = innerW / n;
    const bw = Math.max(14, Math.min(34, slot * 0.48));
    const y = (s) => padT + innerH - (s / niceMax) * innerH;

    const grid = [0, niceMax / 2, niceMax].map((v) => {
      const label = v <= 0 ? '0' : v < 3600 ? `${Math.round(v / 60)}m` : `${(v / 3600).toFixed(v % 3600 === 0 ? 0 : 1)}h`;
      return `
        <line class="chart-grid-line" x1="${padL}" y1="${y(v).toFixed(1)}" x2="${W - padR}" y2="${y(v).toFixed(1)}"
              stroke-width="1" ${v === 0 ? '' : 'stroke-dasharray="3 4"'} />
        <text class="chart-axis-text" x="${padL - 8}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5">${label}</text>`;
    }).join('');

    const bars = trend.map((d, i) => {
      const bx = padL + slot * i + (slot - bw) / 2;
      const bh = d.totalSeconds > 0 ? Math.max(3, (d.totalSeconds / niceMax) * innerH) : 0;
      const by = padT + innerH - bh;
      const lblTop = d.totalSeconds > 0 ? formatShort(d.totalSeconds) : '';
      return `
        <g class="trend-hit${d.totalSeconds > 0 ? ' clickable' : ''}"
           data-act="screen-jump-day" data-date="${esc(d.date)}"
           title="${esc(`${d.date}${d.isToday ? '（今天）' : ''} · ${formatDuration(d.totalSeconds)}`)}">
          <rect x="${(padL + slot * i).toFixed(1)}" y="${padT}" width="${slot.toFixed(1)}" height="${innerH}" fill="transparent" />
          <rect class="bar-fill${d.isToday ? ' today' : ''}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}"
                width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="5"
                opacity="${d.totalSeconds > 0 ? (d.isToday ? '.95' : '.82') : '0'}" />
          ${lblTop ? `<text class="chart-axis-text trend-val" x="${(padL + slot * i + slot / 2).toFixed(1)}" y="${Math.max(11, by - 5).toFixed(1)}" text-anchor="middle" font-size="10">${esc(lblTop)}</text>` : ''}
          <text class="chart-axis-text" x="${(padL + slot * i + slot / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle" font-size="10.5">${esc(d.label)}</text>
        </g>`;
    }).join('');

    return `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" preserveAspectRatio="xMidYMid meet" role="img" aria-label="近 7 天用机趋势">${grid}${bars}</svg>`;
  }

  function importDrawerHtml(ov) {
    const sources = state.usageSources || {};
    const aw = sources.aw;
    const tm = sources.myTimeManager;
    const busy = !!state.usageImporting;
    const ro = ov && ov.readonly;
    const dateRange = (ov && ov.dateRange) || {};
    const rangeNote = dateRange.days > 0
      ? `小督当前已有 <b>${dateRange.days}</b> 天记录（${esc(dateRange.minDate)} ~ ${esc(dateRange.maxDate)}，累计 ${esc(formatDuration(dateRange.totalSeconds))}）`
      : '小督目前还没有导入任何用机历史记录';

    const awCard = `
      <div class="import-card">
        <div class="ic-head">
          <span class="ic-title">ActivityWatch 本机库</span>
          <span class="ic-badge ${aw && !aw.error ? 'ok' : ''}">${aw && !aw.error ? '已检测到' : '未自动找到'}</span>
        </div>
        <div class="ic-meta">${aw && !aw.error
          ? `${esc(aw.minDate || '?')} ~ ${esc(aw.maxDate || '?')} · ${(aw.events || 0).toLocaleString()} 条窗口事件`
          : (aw && aw.error ? esc(aw.error) : '可直接手动指定 peewee-sqlite.v2.db / sqlite.db')}</div>
        ${aw && aw.path ? `<div class="ic-path mono" title="${esc(aw.path)}">${esc(aw.path)}</div>` : ''}
        <div class="ic-actions">
          ${aw && !aw.error ? `<button class="btn small primary" type="button" data-act="screen-import-aw" ${busy || ro ? 'disabled' : ''}>${busy ? '导入中…' : '一键导入缺失日期'}</button>` : ''}
          <button class="btn small" type="button" data-act="screen-pick-import" data-source="aw" ${busy || ro ? 'disabled' : ''}>选择其他 AW 库…</button>
        </div>
      </div>`;

    const tmCard = `
      <div class="import-card">
        <div class="ic-head">
          <span class="ic-title">MyTimeManager 旧库</span>
          <span class="ic-badge ${tm ? 'ok' : ''}">${tm ? '已检测到' : '未找到'}</span>
        </div>
        <div class="ic-meta">${tm
          ? `${esc(tm.minDate || '?')} ~ ${esc(tm.maxDate || '?')} · 约 ${tm.hours} 小时（${tm.rows} 条记录）`
          : '支持导入 time_manager.db 里的 UsageLogs 与分钟时间线'}</div>
        ${tm && tm.path ? `<div class="ic-path mono" title="${esc(tm.path)}">${esc(tm.path)}</div>` : ''}
        <div class="ic-actions">
          ${tm ? `<button class="btn small" type="button" data-act="screen-import-tm" ${busy || ro ? 'disabled' : ''}>${busy ? '导入中…' : '导入缺失日期'}</button>` : ''}
          <button class="btn small" type="button" data-act="screen-pick-import" data-source="mytimemanager" ${busy || ro ? 'disabled' : ''}>选择 time_manager.db…</button>
        </div>
      </div>`;

    const resBox = state.usageImportResult
      ? `<div class="import-result ${state.usageImportResult.ok ? 'good' : 'bad'}">${esc(state.usageImportResult.message || '')}</div>`
      : '';

    return `
      <section class="panel screen-import-panel">
        <div class="import-top">
          <div>
            <h2>导入与数据管理</h2>
            <p class="import-sub">${rangeNote} · 自动按天去重，不会与今日实时记录重复叠加</p>
          </div>
          <label class="import-overwrite">
            <input type="checkbox" id="screen-overwrite-chk" ${state.usageImportOverwrite ? 'checked' : ''} />
            <span>覆盖重算非今日历史日期</span>
          </label>
        </div>
        <div class="import-cards">${awCard}${tmCard}</div>
        ${resBox}
        <div class="import-foot">
          <span class="faint">默认优先补齐缺少的历史日期（保留今天已有实时采样的时段）；勾选「覆盖重算」可用 AW 原始事件重新归纳历史日期。</span>
          <button class="btn small danger-ghost${state.usageConfirmClear ? ' confirming' : ''}" type="button" data-act="screen-clear" ${busy || ro ? 'disabled' : ''}>
            ${state.usageConfirmClear ? '再次点击确认清空全部用机记录' : '清空用机记录'}
          </button>
        </div>
      </section>`;
  }

  function historySectionHtml(hist) {
    const mode = state.usageHistMode || 'day';
    const anchor = state.usageHistDate || todayLocal();
    const isCurrent = hist ? !!hist.isCurrentPeriod : true;
    const totalSec = hist ? (Number(hist.totalSeconds) || 0) : 0;
    const apps = (hist && hist.apps) || [];
    const dailyBars = (hist && hist.dailyBars) || [];

    const pickerHtml = mode === 'month'
      ? `<input class="hist-date-input" id="screen-hist-picker" type="month" value="${esc(anchor.slice(0, 7))}" max="${esc(todayLocal().slice(0, 7))}" aria-label="跳转月份" />`
      : `<input class="hist-date-input" id="screen-hist-picker" type="date" value="${esc(anchor)}" max="${esc(todayLocal())}" aria-label="跳转日期" />`;

    let subVisual = '';
    if (mode === 'day' && hist && hist.timeline && hist.timeline.segments && hist.timeline.segments.length && !hist.isCurrentPeriod) {
      const htl = timelineHtml(hist.timeline, 'hist');
      const cats = (hist.categories || []).slice(0, 6).map((c) => `
        <span class="hist-cat-chip"><span class="app-swatch" style="background:${esc(c.color)}"></span>${esc(c.label)} <b>${esc(formatShort(c.totalSeconds))}</b></span>
      `).join('');
      subVisual = `
        <div class="hist-day-extra">
          ${cats ? `<div class="hist-cat-row">${cats}</div>` : ''}
          <div class="tl-head-inline"><span>当日时间线</span><span>${esc(htl.summary)}</span></div>
          ${htl.body}
        </div>`;
    } else if ((mode === 'week' || mode === 'month') && dailyBars.length && totalSec > 0) {
      const maxD = Math.max(...dailyBars.map((b) => b.totalSeconds), 1800);
      subVisual = `
        <div class="hist-spark" aria-label="每日分布">
          ${dailyBars.map((b) => {
            const hPct = b.totalSeconds > 0 ? Math.max(8, Math.round((b.totalSeconds / maxD) * 100)) : 4;
            return `<button class="hist-spark-bar${b.isToday ? ' today' : ''}${b.totalSeconds <= 0 ? ' empty' : ''}" type="button"
              data-act="screen-jump-day" data-date="${esc(b.date)}"
              title="${esc(`${b.date} · ${formatDuration(b.totalSeconds)}`)}">
              <span class="hsb-fill" style="height:${hPct}%"></span>
              <span class="hsb-lbl">${esc(b.label)}</span>
            </button>`;
          }).join('')}
        </div>`;
    }

    const maxApp = apps.length ? apps[0].totalSeconds : 1;
    const listHtml = apps.length
      ? `<div class="hist-list">${apps.slice(0, 40).map((a) => `
          <div class="hist-row">
            <span class="app-swatch" style="background:${esc(a.color)}"></span>
            <span class="hist-name" title="${esc(a.appName)}">${esc(a.appName)}</span>
            <span class="app-cat-pill">${esc(a.categoryLabel || '其他')}</span>
            <div class="hist-track"><div class="hist-track-fill" style="width:${Math.max(2, (a.totalSeconds / maxApp) * 100).toFixed(1)}%;background:${esc(a.color)}"></div></div>
            <span class="hist-dur">${esc(formatDuration(a.totalSeconds))}</span>
            <span class="hist-pct">${a.percent.toFixed(0)}%</span>
          </div>`).join('')}</div>`
      : '<div class="screen-empty" style="min-height:110px"><span>这一时段没有用机记录</span></div>';

    return `
      <section class="panel screen-history-panel">
        <div class="hist-bar">
          <div class="hist-bar-left">
            <h2>历史记录</h2>
            <div class="seg-group" role="group" aria-label="历史周期">
              <button class="seg-btn${mode === 'day' ? ' active' : ''}" type="button" data-act="screen-hist-mode" data-mode="day">日</button>
              <button class="seg-btn${mode === 'week' ? ' active' : ''}" type="button" data-act="screen-hist-mode" data-mode="week">周</button>
              <button class="seg-btn${mode === 'month' ? ' active' : ''}" type="button" data-act="screen-hist-mode" data-mode="month">月</button>
            </div>
          </div>

          <div class="hist-nav">
            <button class="btn small" type="button" data-act="screen-hist-prev">‹ 上一时段</button>
            <span class="hist-range-label">${esc((hist && hist.rangeLabel) || anchor)}</span>
            ${pickerHtml}
            <button class="btn small" type="button" data-act="screen-hist-next" ${isCurrent ? 'disabled' : ''}>下一时段 ›</button>
            <button class="btn small" type="button" data-act="screen-hist-today" ${isCurrent ? 'disabled' : ''}>${isCurrent ? '当前时段' : '回到今天'}</button>
          </div>

          <div class="hist-total">${totalSec > 0 ? `共 <b>${esc(formatDuration(totalSec))}</b> · ${apps.length} 个应用` : ''}</div>
        </div>
        ${subVisual}
        ${listHtml}
      </section>`;
  }

  function screenDynamicHtml() {
    const ov = state.usage || {};
    const tr = state.usageTracker || ov.tracker || {
      tracking: false, paused: false, isIdle: false, idleThresholdSec: 300, writable: false,
    };
    const apps = ov.apps || [];
    const totalSec = Number(ov.todayTotalSeconds) || 0;
    const tl = ov.timeline || {};
    const onlineText = tl.firstMinute >= 0 ? `在线 ${formatShort(tl.onlineSeconds)}` : '今日暂无';
    const leaveText = tl.firstMinute >= 0 ? `离开 ${formatDuration(tl.idleSeconds)}` : '—';
    const topApp = ov.topApp;

    const slices = buildPieSlices(ov);
    const tlObj = timelineHtml(tl, 'main');

    const maxAppSec = apps.length ? apps[0].totalSeconds : 1;
    const expandedMap = state.usageExpandedApps || {};
    const appListHtml = apps.length
      ? `<div class="app-usage-list">${apps.map((a) => {
          const sites = a.websites || [];
          const expanded = !!expandedMap[a.appName];
          const shownSites = expanded ? sites.slice(0, 16) : sites.slice(0, 3);
          const siteHtml = shownSites.length ? `
            <div class="app-sites">
              ${shownSites.map((s) => `<span class="site-pill" title="${esc(`${s.website} · ${formatDuration(s.totalSeconds)}`)}">${esc(s.website)} <b>${esc(formatShort(s.totalSeconds))}</b></span>`).join('')}
              ${sites.length > 3 ? `<button class="site-more" type="button" data-act="screen-expand-app" data-app="${esc(a.appName)}">${expanded ? '收起' : `+${sites.length - 3} 个网页`}</button>` : ''}
            </div>` : '';
          return `
            <div class="app-usage-row">
              <div class="aur-top">
                <span class="app-swatch" style="background:${esc(a.color)}"></span>
                <span class="aur-name" title="${esc(a.appName)}">${esc(a.appName)}</span>
                <span class="app-cat-pill">${esc(a.categoryLabel || '其他')}</span>
                <span class="aur-dur">${esc(formatDuration(a.totalSeconds))}</span>
                <span class="aur-pct">${a.percent.toFixed(0)}%</span>
              </div>
              <div class="aur-track"><div class="aur-fill" style="width:${Math.max(2, (a.totalSeconds / maxAppSec) * 100).toFixed(1)}%;background:${esc(a.color)}"></div></div>
              ${siteHtml}
            </div>`;
        }).join('')}</div>`
      : '<div class="screen-empty"><span>今天还没有应用记录</span><span class="faint" style="font-size:11.5px">保持开启即可自动统计，或在上方导入 ActivityWatch 历史</span></div>';

    const trend = ov.trend || [];
    const activeTrendDays = trend.filter((d) => d.totalSeconds > 0);
    const peakTrend = trend.reduce((a, b) => (b.totalSeconds > a.totalSeconds ? b : a), { date: '', totalSeconds: 0 });
    const avgTrendSec = activeTrendDays.length
      ? activeTrendDays.reduce((a, d) => a + d.totalSeconds, 0) / activeTrendDays.length
      : 0;

    const showDrawer = state.usageImportOpen || ((ov.dateRange && ov.dateRange.days === 0) && !state.usageImportResult);

    const statusBadgeClass = !tr.writable ? 'ro' : tr.paused ? 'paused' : tr.isIdle ? 'idle' : tr.tracking ? 'on' : 'standby';
    const statusText = !tr.writable
      ? '真库只读（仅浏览历史）'
      : tr.paused
        ? '采集已暂停'
        : tr.isIdle
          ? `空闲停表（无操作 ≥ ${Math.round(tr.idleThresholdSec / 60)}m）`
          : tr.currentApp
            ? `正在记录 · ${tr.currentApp}`
            : '正在监听前台窗口';

    const thresholdVal = Number(tr.idleThresholdSec) || 300;
    const presetThresholds = [60, 180, 300, 600, 900];
    const hasPreset = presetThresholds.includes(thresholdVal);
    const thresholdOptions = (hasPreset ? presetThresholds : [...presetThresholds, thresholdVal].sort((a, b) => a - b))
      .map((sec) => {
        const label = sec < 60 ? `${sec} 秒` : `${Math.round(sec / 60)} 分钟`;
        return `<option value="${sec}" ${sec === thresholdVal ? 'selected' : ''}>闲置 ${label}</option>`;
      }).join('');

    return `
      <div class="page-head">
        <div>
          <h1>电脑用机</h1>
          <p class="page-sub">自动记录前台应用与网页停留（超过闲置阈值自动停表），支持历史浏览与数据导入</p>
        </div>
        <div class="head-side screen-head-side">
          <div class="tracker-chip ${statusBadgeClass}" id="screen-tracker-chip" title="实时前台采集状态">
            <span class="tc-dot"></span>
            <span class="tc-text">${esc(statusText)}</span>
          </div>
          <button class="btn small${tr.paused ? ' primary' : ''}" type="button" data-act="screen-toggle" ${!tr.writable ? 'disabled' : ''}>
            ${tr.paused ? '恢复统计' : '暂停统计'}
          </button>
          <select class="screen-select" id="screen-idle-select" aria-label="空闲判定阈值" ${!tr.writable ? 'disabled' : ''}>
            ${thresholdOptions}
          </select>
          <button class="btn small${showDrawer ? ' active' : ''}" type="button" data-act="screen-import-toggle">历史导入</button>
        </div>
      </div>

      ${showDrawer ? importDrawerHtml(ov) : ''}

      <div class="stat-row screen-kpi-row">
        <div class="stat-cell gold">
          <div class="stat-num" style="font-size:24px">${esc(formatDuration(totalSec))}</div>
          <div class="stat-label">今日用机总计</div>
        </div>
        <div class="stat-cell">
          <div class="stat-num">${apps.length}</div>
          <div class="stat-label">今日使用应用</div>
        </div>
        <div class="stat-cell">
          <div class="stat-num" style="font-size:21px">${esc(onlineText)}</div>
          <div class="stat-label">时段跨度（${esc(leaveText)}）</div>
        </div>
        <div class="stat-cell" style="margin-left:auto;padding-right:0;border-left:0">
          <div class="stat-label">今日最常使用</div>
          <div class="stat-num" style="font-size:16px;font-weight:500;color:var(--ink-2)">
            ${topApp ? `${esc(topApp.appName)} · ${esc(formatShort(topApp.totalSeconds))}` : '—'}
          </div>
        </div>
      </div>

      <div class="screen-top-grid">
        <section class="panel screen-pie-panel">
          <div class="chart-head">
            <h2>今日占比</h2>
            <div class="seg-group" style="margin-left:auto" role="group" aria-label="占比维度">
              <button class="seg-btn${state.usagePieMode === 'app' ? ' active' : ''}" type="button" data-act="screen-pie-mode" data-mode="app">按应用</button>
              <button class="seg-btn${state.usagePieMode === 'category' ? ' active' : ''}" type="button" data-act="screen-pie-mode" data-mode="category">按分类</button>
            </div>
          </div>
          ${donutSvg(slices, totalSec)}
        </section>

        <section class="panel screen-list-panel">
          <div class="chart-head">
            <h2>应用使用清单</h2>
            <span class="cap" style="margin-left:auto">${apps.length ? `${esc(formatDuration(totalSec))} · ${apps.length} 个应用` : '暂无数据'}</span>
          </div>
          ${appListHtml}
        </section>
      </div>

      <section class="panel screen-timeline-panel">
        <div class="chart-head">
          <h2>今日时间线</h2>
          <span class="cap" style="margin-left:auto">${esc(tlObj.summary)}</span>
        </div>
        ${tlObj.body}
      </section>

      <section class="panel screen-trend-panel">
        <div class="chart-head">
          <h2>近 7 天用机趋势</h2>
          <span class="cap">${peakTrend.totalSeconds > 0 ? `峰值 ${esc(formatDuration(peakTrend.totalSeconds))} · 日均 ${esc(formatDuration(avgTrendSec))} · 点柱子查当日明细` : '暂无趋势数据'}</span>
        </div>
        <div class="screen-trend-area">${trendChartHtml(trend)}</div>
      </section>

      ${historySectionHtml(state.usageHistory)}
    `;
  }

  function pageScreen() {
    if (state.usageErr && !state.usage) {
      return `<div class="page-head"><div><h1>电脑用机</h1></div></div>
        <div class="empty">${esc(state.usageErr)}</div>`;
    }
    if (!state.usage) {
      return `<div class="page-head"><div><h1>电脑用机</h1></div></div>
        <div class="empty">正在读取用机记录…</div>`;
    }
    return `<div id="screen-dynamic">${screenDynamicHtml()}</div>`;
  }

  function paintTrackerChip(tr) {
    if (!tr) return;
    state.usageTracker = tr;
    const chip = $('#screen-tracker-chip');
    if (!chip) return;
    const statusBadgeClass = !tr.writable ? 'ro' : tr.paused ? 'paused' : tr.isIdle ? 'idle' : tr.tracking ? 'on' : 'standby';
    const statusText = !tr.writable
      ? '真库只读（仅浏览历史）'
      : tr.paused
        ? '采集已暂停'
        : tr.isIdle
          ? `空闲停表（无操作 ≥ ${Math.round(tr.idleThresholdSec / 60)}m）`
          : tr.currentApp
            ? `正在记录 · ${tr.currentApp}`
            : '正在监听前台窗口';
    chip.className = `tracker-chip ${statusBadgeClass}`;
    const tEl = chip.querySelector('.tc-text');
    if (tEl) tEl.textContent = statusText;
  }

  function renderScreenDynamic() {
    const box = $('#screen-dynamic');
    if (!box) {
      if (state.tab === 'screen' && typeof A.render === 'function') A.render();
      return;
    }
    box.innerHTML = screenDynamicHtml();
  }

  async function onScreenAction(act, el) {
    if (act === 'screen-pie-mode') {
      const m = el.dataset.mode === 'category' ? 'category' : 'app';
      if (m === state.usagePieMode) return;
      state.usagePieMode = m;
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-toggle') {
      if (!wg.usageTrackerToggle) return;
      const r = await wg.usageTrackerToggle();
      if (!r || !r.ok) {
        toast((r && r.message) || '切换采集状态失败', 'bad');
        return;
      }
      state.usageTracker = r.status;
      if (state.usage) state.usage.tracker = r.status;
      toast(r.status.paused ? '已暂停屏幕用机统计' : '已恢复屏幕用机统计', 'good');
      await loadScreenData({ includeHistory: true });
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-import-toggle') {
      state.usageImportOpen = !state.usageImportOpen;
      state.usageConfirmClear = false;
      if (state.usageImportOpen) await loadScreenData({ includeHistory: false, includeSources: true });
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-expand-app') {
      const appName = el.dataset.app || '';
      if (!appName) return;
      state.usageExpandedApps = state.usageExpandedApps || {};
      state.usageExpandedApps[appName] = !state.usageExpandedApps[appName];
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-import-aw' || act === 'screen-import-tm' || act === 'screen-pick-import') {
      if (state.usageImporting || !wg.usageImport) return;
      const source = act === 'screen-import-tm'
        ? 'mytimemanager'
        : act === 'screen-pick-import'
          ? (el.dataset.source || 'aw')
          : 'aw';
      let filePath = null;
      if (act === 'screen-pick-import' && wg.usagePickDbFile) {
        const picked = await wg.usagePickDbFile();
        if (!picked || !picked.ok || picked.canceled || !picked.path) return;
        filePath = picked.path;
      }
      state.usageImporting = true;
      state.usageImportResult = null;
      renderScreenDynamic();
      try {
        const res = await wg.usageImport({
          source,
          filePath,
          mode: state.usageImportOverwrite ? 'overwrite' : 'fill-missing',
        });
        state.usageImportResult = res || { ok: false, message: '导入返回空' };
        if (res && res.ok) {
          toast(res.message || '导入完成', res.skippedAll ? '' : 'good');
          await loadScreenData({ includeHistory: true, includeSources: true });
        } else {
          toast((res && res.message) || '导入失败', 'bad');
        }
      } finally {
        state.usageImporting = false;
        renderScreenDynamic();
      }
      return;
    }
    if (act === 'screen-clear') {
      if (!state.usageConfirmClear) {
        state.usageConfirmClear = true;
        renderScreenDynamic();
        return;
      }
      state.usageConfirmClear = false;
      if (!wg.usageClear) return;
      const r = await wg.usageClear();
      if (r && r.ok) {
        state.usageImportResult = null;
        toast('已清空全部用机记录', 'good');
        await loadScreenData({ includeHistory: true, includeSources: true });
      } else {
        toast((r && r.message) || '清空失败', 'bad');
      }
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-hist-mode') {
      const m = el.dataset.mode;
      if (!['day', 'week', 'month'].includes(m)) return;
      state.usageHistMode = m;
      state.usageHistDate = todayLocal();
      await loadScreenHistoryOnly();
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-hist-prev' || act === 'screen-hist-next' || act === 'screen-hist-today') {
      const mode = state.usageHistMode || 'day';
      const today = todayLocal();
      let nextDate = state.usageHistDate || today;
      if (act === 'screen-hist-today') {
        nextDate = today;
      } else {
        const sign = act === 'screen-hist-prev' ? -1 : 1;
        if (mode === 'day') nextDate = addDaysLocal(nextDate, sign);
        else if (mode === 'week') nextDate = addDaysLocal(nextDate, sign * 7);
        else nextDate = addMonthsLocal(nextDate, sign);
        if (nextDate > today) nextDate = today;
      }
      state.usageHistDate = nextDate;
      await loadScreenHistoryOnly();
      renderScreenDynamic();
      return;
    }
    if (act === 'screen-jump-day') {
      const d = el.dataset.date;
      if (!d || d > todayLocal()) return;
      state.usageHistMode = 'day';
      state.usageHistDate = d;
      await loadScreenHistoryOnly();
      renderScreenDynamic();
      const hp = $('.screen-history-panel');
      if (hp && hp.scrollIntoView) hp.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  async function onScreenChange(target) {
    if (!target) return;
    if (target.id === 'screen-idle-select' && wg.usageSetIdleThreshold) {
      const sec = Number(target.value) || 300;
      const r = await wg.usageSetIdleThreshold(sec);
      if (r && r.ok) {
        if (state.usageTracker) state.usageTracker.idleThresholdSec = r.idleThresholdSec;
        toast(`空闲停表阈值已设为 ${Math.round(r.idleThresholdSec / 60)} 分钟`, r.persisted === false ? '' : 'good');
      }
      return;
    }
    if (target.id === 'screen-overwrite-chk') {
      state.usageImportOverwrite = !!target.checked;
      return;
    }
    if (target.id === 'screen-hist-picker') {
      const val = String(target.value || '').trim();
      if (!val) return;
      const today = todayLocal();
      if (/^\d{4}-\d{2}$/.test(val)) {
        state.usageHistDate = `${val}-01`;
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        state.usageHistDate = val > today ? today : val;
      } else {
        return;
      }
      await loadScreenHistoryOnly();
      renderScreenDynamic();
    }
  }

  function handleScreenHover(e) {
    if (state.tab !== 'screen') return;
    const tSeg = e.target && e.target.closest ? e.target.closest('.tl-seg') : null;
    if (tSeg) {
      const prefix = tSeg.dataset.tlTarget || 'main';
      const out = $(`#tl-readout-${prefix}`);
      if (out && tSeg.dataset.tlText) out.textContent = tSeg.dataset.tlText;
      return;
    }
    const sEl = e.target && e.target.closest ? e.target.closest('[data-slice-idx]') : null;
    if (sEl) {
      const idx = sEl.dataset.sliceIdx;
      const center = $('#donut-center');
      if (center) {
        center.innerHTML = `
          <div class="dc-num">${esc(sEl.dataset.slicePct || '')}</div>
          <div class="dc-sub" title="${esc(sEl.dataset.sliceName || '')}">${esc(sEl.dataset.sliceName || '')} · ${esc(sEl.dataset.sliceDur || '')}</div>`;
      }
      $$('.donut-seg, .donut-leg-row').forEach((x) => x.classList.toggle('hi', x.dataset.sliceIdx === idx));
    }
  }

  function handleScreenHoverOut(e) {
    if (state.tab !== 'screen') return;
    const fromSlice = e.target && e.target.closest ? e.target.closest('[data-slice-idx]') : null;
    const toSlice = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-slice-idx]') : null;
    if (fromSlice && !toSlice) {
      $$('.donut-seg.hi, .donut-leg-row.hi').forEach((x) => x.classList.remove('hi'));
      const center = $('#donut-center');
      const total = (state.usage && state.usage.todayTotalSeconds) || 0;
      if (center) {
        center.innerHTML = `<div class="dc-num">${esc(formatShort(total))}</div><div class="dc-sub">今日累计</div>`;
      }
    }
    const fromTl = e.target && e.target.closest ? e.target.closest('.tl-seg') : null;
    const toTl = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('.tl-seg') : null;
    if (fromTl && !toTl) {
      const prefix = fromTl.dataset.tlTarget || 'main';
      const out = $(`#tl-readout-${prefix}`);
      if (out) out.textContent = '将鼠标悬停在色块上查看详细时段与停留应用';
    }
  }

  Object.assign(A, {
    loadScreenData,
    loadScreenHistoryOnly,
    renderScreenDynamic,
    paintTrackerChip,
    onScreenAction,
    onScreenChange,
    handleScreenHover,
    handleScreenHoverOut,
  });
  A.pages.screen = pageScreen;
})();

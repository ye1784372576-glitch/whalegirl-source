'use strict';

(() => {
  const wg = window.api;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  const pad2 = (n) => String(n).padStart(2, '0');

  function clockOf(ms) {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000));
    return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
  }

  const TODO_DAY_START_HOUR = 4;

  function todayLocal(now = new Date()) {
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }

  /** 待办逻辑日 'YYYY-MM-DD'（凌晨 4:00 前仍视作前一天）。 */
  function todoTodayLocal(now = new Date()) {
    const shift = now.getHours() < TODO_DAY_START_HOUR ? 1 : 0;
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - shift);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function dateBadge() {
    const d = new Date();
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${wd}`;
  }

  function humanIn(ms) {
    const mins = Math.max(0, Math.round(ms / 60000));
    if (mins < 1) return '不到 1 分钟';
    if (mins < 60) return `${mins} 分钟后`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} 小时 ${m} 分后` : `${h} 小时后`;
  }

  const ICON = {
    focus: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.6V12l3 1.9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    reminders: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 9.4a6 6 0 0 1 12 0c0 4.8 1.9 5.8 1.9 5.8H4.1S6 14.2 6 9.4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M9.8 19.3a2.2 2.2 0 0 0 4.4 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    stats: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 20V4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M4 20h16" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M8.5 20v-6.2M13 20V9.4M17.5 20V6.6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>',
    screen: '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="4.5" width="17" height="12" rx="2.6" stroke="currentColor" stroke-width="1.6"/><path d="M8.5 20h7M12 16.5V20" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M7.2 11.2h2.2l1.6-2.8 2 4.6 1.5-1.8h2.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    todos: '<svg viewBox="0 0 24 24" fill="none"><rect x="3.6" y="4.4" width="16.8" height="15.2" rx="3.2" stroke="currentColor" stroke-width="1.6"/><path d="M7.8 9.6l1.9 1.9 3.5-3.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M7.8 15.2h8.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    about: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.6"/><path d="M12 11v5.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="7.9" r="1.05" fill="currentColor"/></svg>',
  };

  const NAV = [
    { key: 'focus', label: '专注' },
    { key: 'todos', label: '待办' },
    { key: 'reminders', label: '提醒' },
    { key: 'stats', label: '统计' },
    { key: 'screen', label: '用机' },
    { key: 'about', label: '关于' },
  ];

  const PERIOD_LABEL = { today: '今日', week: '近 7 天', month: '本月', year: '今年', all: '全部' };

  const state = {
    tab: 'focus',
    period: 'month',
    availability: null,
    view: null,
    scope: { month: null, day: null },
    appInfo: null,
    reminders: null,
    next: null,
    remErr: null,
    checkin: null,
    taskList: null,
    taskErr: null,
    todos: null,
    todoErr: null,
    todoFilter: 'all',
    todoTag: null,
    todoEditing: null,
    todoEditDraft: '',
    todoSubmitting: false,
    todoSaving: false,
    scrollByTab: {},
    pendingScrollRestore: null,
    confirmDel: null,
    justDoneId: null,
    dragTodoId: null,
    dragFromQ: null,
    moveTodoId: null,
    prioMemo: {},
    dragTimer: 0,
    confirmClear: false,
    resetCompose: false,
    composeTouched: {},
    editDraftByTodo: {},
    pomo: null,
    timer: null,
    recent: null,
    minutes: 25,
    theme: 'dark',
    quiet: null,
    usage: null,
    usageErr: null,
    usageTracker: null,
    usagePieMode: 'app',
    usageHistMode: 'day',
    usageHistDate: todayLocal(),
    usageHistory: null,
    usageSources: null,
    usageImportOpen: false,
    usageImporting: false,
    usageImportOverwrite: false,
    usageImportResult: null,
    usageExpandedApps: {},
    usageConfirmClear: false,
    bootDrillApplied: false,
    booted: false,
  };

  function toast(msg, kind = '') {
    const host = $('#toast-host');
    if (!host) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`.trim();
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  function dbBanner() {
    const info = state.appInfo;
    if (!info || info.dbOk) return '';
    return `<div class="diag-banner">
      <div><b>数据库没连上</b>：${esc(info.dbError || '未知原因')}<br />
      界面里的数字会显示为 0 或空，不是"没有数据"。检查启动参数里的 <b>--db</b>。</div>
    </div>`;
  }

  function renderDiag() {
    const host = $('#diag-host');
    if (!host) return;
    host.innerHTML = dbBanner();
  }

  window.state = state;
  window.WGApp = {
    wg, $, $$, esc, pad2, clockOf, todayLocal, todoTodayLocal, TODO_DAY_START_HOUR, dateBadge, humanIn,
    ICON, NAV, PERIOD_LABEL, state, toast, dbBanner, renderDiag,
    pages: {},
  };
})();

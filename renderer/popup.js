'use strict';

/* 弹窗渲染层：把 URL 查询参数里的文案填进卡片。
   为什么走查询参数而不是 IPC：main 侧只需要 loadFile + query，一条往返都不用，
   而且**渲染结果可以直接从 DOM 读出来做断言**（这正是上一版缺的那一环 ——
   自检只断言了 window.create/show/focus 的调用序列，**没断言画出来了什么**，
   结果弹出来是个空壳）。 */

const q = new URLSearchParams(location.search);
if (q.get('theme') === 'light') document.documentElement.dataset.theme = 'light';
const text = (k, d) => {
  const v = q.get(k);
  return v === null || v === '' ? d : v;
};

document.getElementById('greeting').textContent = text('greeting', '嗨，学习辛苦啦！');
document.getElementById('message').textContent = text('message', '到点了');
document.getElementById('hint').textContent = text('hint', '');
const footer = text('footer', '');
const footEl = document.getElementById('footer');
footEl.textContent = footer;
if (!footer) footEl.style.display = 'none';

document.getElementById('btn-open').textContent = text('buttonOpen', '开始计时并关闭');
document.getElementById('btn-later').textContent = text('buttonLater', '稍后');

// 按钮 → 让 main 侧走 popup-core 的 confirmOpen / later（真正复制剪贴板、开浏览器、起倒计时）
// ⚠️ 按下后**立刻**禁掉两个按钮（本地反馈），别再让用户狂点 ——
//    用户实机反馈"要按好几次才关掉"，一半原因就是点下去**没有任何视觉反馈**。
const btnOpen = document.getElementById('btn-open');
const btnLater = document.getElementById('btn-later');
const statusEl = document.getElementById('status');

function lockButtons(pressed) {
  btnOpen.disabled = true;
  btnLater.disabled = true;
  document.body.dataset.pressed = pressed;
}

btnOpen.addEventListener('click', () => {
  if (btnOpen.disabled) return;              // 本地幂等（main 侧还有一层）
  lockButtons('open');
  statusEl.textContent = '已确认，正在倒计时…';
  statusEl.classList.add('visible');
  document.body.dataset.action = 'open';
  if (window.api && window.api.popupAction) window.api.popupAction('open');
});

btnLater.addEventListener('click', () => {
  if (btnLater.disabled) return;
  lockButtons('later');
  statusEl.textContent = '已选「稍后」，5 分钟后再说';
  statusEl.classList.add('visible');
  document.body.dataset.action = 'later';
  if (window.api && window.api.popupAction) window.api.popupAction('later');
});

// ---- main 侧推来的卡片状态（按钮态 + 倒计时文案）----
if (window.api && window.api.onPopupState) {
  window.api.onPopupState((state) => {
    if (!state) return;
    if (typeof state.buttonOpenDisabled === 'boolean') btnOpen.disabled = state.buttonOpenDisabled;
    if (typeof state.buttonLaterDisabled === 'boolean') btnLater.disabled = state.buttonLaterDisabled;
    if (state.statusText) {
      statusEl.textContent = state.statusText;
      statusEl.classList.add('visible');
    }
    if (state.justConfirmed) {
      btnOpen.textContent = '已确认';
      document.body.dataset.pressed = 'open';
    }
    if (state.phase === 'snoozed') {
      document.body.dataset.pressed = 'later';
    }
  });
}

// 供自检读渲染结果（不含任何副作用）
window.__popupText = () => ({
  greeting: document.getElementById('greeting').textContent,
  message: document.getElementById('message').textContent,
  hint: document.getElementById('hint').textContent,
  footer: document.getElementById('footer').textContent,
  buttonOpen: document.getElementById('btn-open').textContent,
  buttonLater: document.getElementById('btn-later').textContent,
  // 倒计时可见性 + 文案（自检断言"倒计时看得见"用这个，不靠截图）
  statusText: document.getElementById('status').textContent,
  statusVisible: document.getElementById('status').classList.contains('visible'),
  buttonOpenDisabled: document.getElementById('btn-open').disabled,
  buttonLaterDisabled: document.getElementById('btn-later').disabled,
  cardVisible: (() => {
    const r = document.getElementById('card').getBoundingClientRect();
    return r.width > 100 && r.height > 100;
  })(),
  cardBox: (() => {
    const r = document.getElementById('card').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })(),
});

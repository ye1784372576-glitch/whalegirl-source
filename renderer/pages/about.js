'use strict';

(() => {
  const A = window.WGApp;
  const { esc, state } = A;

  function pageAbout() {
    const info = state.appInfo || {};
    const dbState = info.dbOk
      ? (info.allowRealWrite ? '已连接 · 正常落库' : '已连接 · 只读模式（启动需加 --allow-real-write）')
      : '未连接';

    return `
      <div class="page-head">
        <div>
          <h1>关于</h1>
          <p class="page-sub">待办清单 · 定时提醒 · 专注计时 · 专注统计 · 电脑用机</p>
        </div>
      </div>

      <div class="about-grid">
        <div class="about-figure">
          <img src="assets/whale-girl-rest.png" alt="小督" />
          <div class="fig-cap">一起专注一小会儿吧</div>
        </div>

        <div>
          <div class="about-name">小督 WhaleGirl</div>
          <div class="about-tagline">到点提醒你汇报进度，顺手记下专注时间与每日待办</div>
          <p class="about-p">
            到点弹出提醒向 DeepSeek 汇报进度；专注计时常驻托盘，关掉窗口也不会停；
            待办与番茄钟打通，支持四象限整理与每日凌晨 04:00 自动换日。
          </p>

          <div class="about-kv">
            <div class="kv-row"><span class="k">数据状态</span><span class="v ${info.dbOk ? 'ok' : 'bad'}">${esc(dbState)}</span></div>
            <div class="kv-row"><span class="k">数据位置</span><span class="v mono">${esc(info.dbPath || '（无）')}</span></div>
            <div class="kv-row"><span class="k">快捷键</span><span class="v">F11 全屏 · Ctrl+1~6 切页 · Ctrl+Shift+T 深浅色 · Space 开始/暂停</span></div>
          </div>

          <div class="license">
            <h3>署名与许可</h3>
            <p>角色立绘素材：Neko3000/deepseek-whalechan（<a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">CC BY-NC-SA 4.0</a>）</p>
            <p>个人非商业同人作品，二次分发或衍生请沿用 CC BY-NC-SA 4.0 并保留以上素材署名。</p>
          </div>
        </div>
      </div>`;
  }

  A.pages.about = pageAbout;
})();

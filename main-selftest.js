'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 极简 PNG 体检（只支持 truecolor/truecolor+alpha 8bit）。 */
function pngHealth(buf) {
  const zlib = require('node:zlib');
  try {
    let off = 8;
    let w = 0;
    let h = 0;
    let bd = 0;
    let ct = 0;
    const idat = [];
    while (off < buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bd = data[8]; ct = data[9]; }
      else if (type === 'IDAT') idat.push(data);
      else if (type === 'IEND') break;
      off += 12 + len;
    }
    if (bd !== 8) return { error: 'bit depth ' + bd, w, h };
    const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    if (!channels) return { error: 'colorType ' + ct, w, h };
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = w * channels;
    const prev = Buffer.alloc(stride);
    const colors = new Set();
    let sum = 0;
    let sumSq = 0;
    let n = 0;
    let dark = 0;
    let bright = 0;
    const line = Buffer.alloc(stride);
    for (let y = 0; y < h; y += 1) {
      const ft = raw[y * (stride + 1)];
      const src = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
      for (let x = 0; x < stride; x += 1) {
        const a = x >= channels ? line[x - channels] : 0;
        const b = prev[x];
        const c = x >= channels ? prev[x - channels] : 0;
        let v = src[x];
        if (ft === 1) v += a;
        else if (ft === 2) v += b;
        else if (ft === 3) v += (a + b) >> 1;
        else if (ft === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        }
        line[x] = v & 0xff;
      }
      for (let x = 0; x < w; x += 4) {
        const o = x * channels;
        const r = line[o];
        const g = channels >= 3 ? line[o + 1] : line[o];
        const bb = channels >= 3 ? line[o + 2] : line[o];
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * bb;
        sum += lum;
        sumSq += lum * lum;
        n += 1;
        if (lum < 16) dark += 1;
        if (lum > 150) bright += 1;
        if (colors.size < 60000) colors.add((r << 16) | (g << 8) | bb);
      }
      line.copy(prev);
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    const distinctColors = colors.size;
    const suspicious = distinctColors < 300 || std < 4;
    return {
      w, h, distinctColors,
      meanLuminance: +mean.toFixed(2),
      stdLuminance: +std.toFixed(2),
      pctDark: +(dark / n * 100).toFixed(2),
      pctBright: +(bright / n * 100).toFixed(2),
      suspicious,
      verdict: suspicious ? '★ 可疑：近乎单色，可能是空渲染' : 'OK：有真实画面内容',
    };
  } catch (e) {
    return { error: e.message };
  }
}

async function captureTo(win, file) {
  await win.webContents.executeJavaScript(
    'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,120))))'
  );
  const img = await win.webContents.capturePage();
  const buf = img.toPNG();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  let pageState = null;
  try {
    pageState = await win.webContents.executeJavaScript(
      '({ tab: (window.__stats&&window.__stats.tab)||null, period: (window.__stats&&window.__stats.period)||null,'
      + ' drillScope: (window.__stats&&window.__stats.drillScope)||null,'
      + ' drillLevel: (window.__stats&&window.__stats.drillView&&window.__stats.drillView.level)||null,'
      + ' drillMode: (window.__stats&&window.__stats.drillView&&window.__stats.drillView.bucketMode)||null,'
      + ' bars: document.querySelectorAll("#chart-area rect").length,'
      + ' donut: document.querySelectorAll("#donut-area path, #donut-area circle").length })'
    );
  } catch { /* 忽略 */ }
  return { file, bytes: buf.length, health: pngHealth(buf), pageState };
}

function writeBootReport({ flags, bootMetrics, app }) {
  const rp = path.resolve(String(flags['boot-report']));
  const metrics = app.getAppMetrics ? app.getAppMetrics() : [];
  fs.mkdirSync(path.dirname(rp), { recursive: true });
  fs.writeFileSync(rp, JSON.stringify({
    generatedAt: new Date().toISOString(),
    electron: {
      type: process.type,
      electron: process.versions.electron,
      runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    },
    boot: {
      processStartEpoch: bootMetrics.processStart,
      locateMs: bootMetrics.locateMs,
      openMs: bootMetrics.openMs,
      totalDbMs: bootMetrics.totalDbMs,
      readyMs: bootMetrics.readyMs,
      firstShowMs: bootMetrics.firstShowMs,
    },
    cpuByProcess: metrics.map((m) => ({
      type: m.type,
      pid: m.pid,
      cpuPercent: m.cpu && m.cpu.percentCPUUsage,
      workingSetKB: m.memory && m.memory.workingSetSize,
    })),
  }, null, 2), 'utf8');
  app.quit();
}

async function runProbeMode({ flags, mainWindow, dbInfo, app }) {
  const specPath = path.resolve(String(flags.probe));
  let specText = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { specText = fs.readFileSync(specPath, 'utf8'); break; } catch { await sleep(120); }
  }
  if (specText === null) throw new Error(`探针 spec 读不到（重试 12 次后仍失败）：${specPath}`);
  const spec = JSON.parse(specText);
  const delay = Number(flags.delay) || 1200;
  const outPath = path.resolve(String(flags.out || (specPath + '.result.json')));
  const results = [];
  if (!mainWindow.isVisible()) {
    mainWindow.show();
    await sleep(320);
  }
  const writePartial = (extra) => {
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        electron: {
          type: process.type,
          electron: process.versions.electron,
          node: process.versions.node,
          chrome: process.versions.chrome,
          runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
        },
        db: { ok: dbInfo.ok, path: dbInfo.path, source: dbInfo.source },
        results,
        error: extra || null,
      }, null, 2), 'utf8');
    } catch { /* ignore */ }
  };
  await sleep(delay);
  for (const step of spec.steps || []) {
    writePartial(`pending step: ${step.name}`);
    try {
      if (step.js) {
        await mainWindow.webContents.executeJavaScript(
          `(async () => {
             try {
               const rv = (${String(step.js)});
               const val = (rv && typeof rv.then === 'function') ? await rv : rv;
               window.__jsResult = (typeof val === 'string') ? val.slice(0, 400) : JSON.stringify(val).slice(0, 600);
               return val;
             } catch (e) {
               window.__stepErr = String((e && e.stack) || e).slice(0, 300);
               window.__jsResult = '__STEP_ERROR__';
               return '__STEP_ERROR__';
             }
           })()`
        );
      }
      if (step.geomSelectors) {
        await mainWindow.webContents.executeJavaScript(
          `window.__geomSelectors = ${JSON.stringify(step.geomSelectors)};`
        );
      }
      if (step.drillActions) {
        await mainWindow.webContents.executeJavaScript(
          `window.__pendingDrillActions = ${JSON.stringify(step.drillActions)};`
        );
      }
      const r = await Promise.race([
        mainWindow.webContents.executeJavaScript(
          `window.__probe(${JSON.stringify(step.tab)}, ${step.period ? JSON.stringify(step.period) : 'null'})`
        ),
        new Promise((_, rej) => setTimeout(() => rej(new Error('step timeout 15s')), 15000)),
      ]);
      results.push({ ...step, probe: r });
    } catch (e) {
      results.push({ ...step, probe: null, error: String(e && e.message || e) });
    }
    writePartial(null);
  }
  writePartial(null);
  if (flags.shot) {
    await mainWindow.webContents.executeJavaScript(
      'new Promise(r=>{ const f=()=>requestAnimationFrame(()=>requestAnimationFrame(f2));'
      + ' const f2=()=>setTimeout(r,260); f(); })'
    );
    try { mainWindow.webContents.invalidate(); } catch { /* 有的版本没有 */ }
    await sleep(900);
    const shotPath = path.resolve(String(flags.shot));
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    const hr = await captureTo(mainWindow, shotPath);
    fs.writeFileSync(shotPath + '.health.json', JSON.stringify(hr, null, 2), 'utf8');
  }
  app.quit();
}

async function runShotAllMode({ flags, mainWindow, dbInfo, app }) {
  const outDir = path.resolve(String(flags['shot-all']));
  const delay = Number(flags.delay) || 1200;
  await sleep(delay);
  const shots = [];
  const tabs = ['todos', 'focus', 'reminders', 'stats', 'screen', 'about'];
  for (const tab of tabs) {
    await mainWindow.webContents.executeJavaScript(`window.__setTab(${JSON.stringify(tab)}, null)`);
    await sleep(delay);
    shots.push(await captureTo(mainWindow, path.join(outDir, `page-${tab}.png`)));
  }
  const periods = ['today', 'week', 'month', 'year', 'all'];
  for (const p of periods) {
    await mainWindow.webContents.executeJavaScript(`window.__setTab('stats', ${JSON.stringify(p)})`);
    await sleep(delay);
    shots.push(await captureTo(mainWindow, path.join(outDir, `stats-${p}.png`)));
  }
  await mainWindow.webContents.executeJavaScript('window.__setTab("focus", null)');
  await sleep(delay);
  const img = await mainWindow.webContents.capturePage();
  const firstBuf = img.toPNG();
  fs.writeFileSync(path.join(outDir, 'default-first-screen.png'), firstBuf);

  const report = {
    generatedAt: new Date().toISOString(),
    electron: {
      type: process.type,
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
      runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    },
    db: { ok: dbInfo.ok, path: dbInfo.path, source: dbInfo.source },
    defaultFirstScreen: {
      file: path.join(outDir, 'default-first-screen.png'),
      bytes: firstBuf.length,
      health: pngHealth(firstBuf),
    },
    shots,
  };
  const repPath = flags.report ? path.resolve(String(flags.report)) : path.join(outDir, 'shot-report.json');
  fs.mkdirSync(path.dirname(repPath), { recursive: true });
  fs.writeFileSync(repPath, JSON.stringify(report, null, 2), 'utf8');
  app.quit();
}

async function runShotMode({ flags, mainWindow, heartbeat, app }) {
  await sleep(Number(flags.delay) || 1500);
  if (flags.tab) {
    try {
      const tabRes = await mainWindow.webContents.executeJavaScript(
        `(function(){
           if (typeof window.__setTab !== 'function') {
             return { __missing: true, boot: window.__lastErr || null };
           }
           return window.__setTab(${JSON.stringify(String(flags.tab))}, ${flags.period ? JSON.stringify(String(flags.period)) : 'null'});
         })()`
      );
      heartbeat(`[shot] 切页签 tab=${flags.tab} -> ${JSON.stringify(tabRes)}`);
    } catch (e) {
      let inner = null;
      try { inner = await mainWindow.webContents.executeJavaScript('window.__setTabError || null'); } catch { /* ignore */ }
      heartbeat(`[shot] 切页签失败 tab=${flags.tab}：${e.message} || 渲染层: ${inner}`);
      process.stderr.write(`[shot] 切页签失败 tab=${flags.tab}: ${e.message}\n渲染层堆栈: ${inner}\n`);
    }
  }
  await sleep(Number(flags.delay) || 1500);
  const r = await captureTo(mainWindow, path.resolve(String(flags.shot)));
  fs.writeFileSync(path.resolve(String(flags.shot)) + '.health.json', JSON.stringify(r, null, 2), 'utf8');
  app.quit();
}

function runPopupSelfTest({ outPath, startReminderLoop, noPopup }) {
  const { ReminderPopup } = require('./popup-core');

  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const nowKey = `${p2(now.getHours())}:${p2(now.getMinutes())}`;
  const REM = [{ id: 'selftest-1', time: nowKey, label: '自检提醒', enabled: 1, message: '', hint: '', greeting: '' }];

  function recorder() {
    const calls = [];
    const push = (k, d) => calls.push({ k, d });
    return {
      calls,
      clipboard: { writeText: (t) => push('clipboard.writeText', t) },
      shell: { openExternal: async (u) => { push('shell.openExternal', u); return true; } },
      window: {
        create: (o) => { const w = { closed: false }; push('window.create', { alwaysOnTop: o.alwaysOnTop, skipTaskbar: o.skipTaskbar }); return w; },
        show: () => push('window.show', null),
        focus: () => push('window.focus', null),
        setAlwaysOnTop: (_w, v) => push('window.setAlwaysOnTop', v),
        close: (w) => { push('window.close', null); if (w) w.closed = true; },
        isDestroyed: (w) => !!(w && w.closed),
      },
      timer: { setTimeout: (fn, ms) => { push('timer.setTimeout', ms); return { fn, ms }; }, clearTimeout: () => {} },
    };
  }

  function makeFakePopup() {
    const rec = recorder();
    const p = new ReminderPopup(rec, { countdownMs: 6000 });
    return { popup: p, rec };
  }

  const result = { generatedAt: new Date().toISOString(), demo: '自检不弹真窗（记录器注入）', cases: [] };

  {
    const { popup } = makeFakePopup();
    const loop = startReminderLoop({ noPopup: true, popup, reminders: REM, manual: true });
    const r1 = loop.tick(now);
    const r2 = loop.tick(new Date(now.getTime() + 20 * 1000));
    result.cases.push({
      name: '反例：--no-popup → 不建窗',
      pass: r1.fired === true && r1.popupShown === false && r2.fired === false && r2.popupShown === false,
      detail: { firstFire: r1.fired, firstPopupShown: r1.popupShown, secondFire: r2.fired, secondPopupShown: r2.popupShown, popupEvents: popup.events.map((e) => e.kind) },
    });
  }

  {
    const { popup, rec } = makeFakePopup();
    const loop = startReminderLoop({ noPopup: false, popup, reminders: REM, manual: true });
    const r1 = loop.tick(now);
    const r2 = loop.tick(new Date(now.getTime() + 20 * 1000));
    const creates = rec.calls.filter((c) => c.k === 'window.create');
    const seq = rec.calls.filter((c) => ['window.create', 'window.setAlwaysOnTop', 'window.show', 'window.focus'].includes(c.k)).map((c) => c.k);
    result.cases.push({
      name: '正例：默认 → 真的建窗（置顶/不占任务栏），且同分钟只弹一次',
      pass: r1.fired === true && r1.popupShown === true && creates.length === 1
            && r2.fired === false && r2.popupShown === false
            && creates[0].d.alwaysOnTop === true && creates[0].d.skipTaskbar === true
            && JSON.stringify(seq) === JSON.stringify(['window.create', 'window.setAlwaysOnTop', 'window.show', 'window.focus']),
      detail: {
        firstFire: r1.fired, firstPopupShown: r1.popupShown,
        secondFire: r2.fired, secondPopupShown: r2.popupShown,
        createCount: creates.length, createOpts: creates[0] && creates[0].d, sequence: seq,
      },
    });
  }

  result.cases.push({
    name: '设计确认：未传 --no-popup 时 NO_POPUP=false（忘传 = 真的弹）',
    pass: noPopup === false,
    detail: { NO_POPUP: noPopup, argvHasNoPopup: process.argv.includes('--no-popup') },
  });

  result.pass = result.cases.filter((c) => c.pass).length;
  result.total = result.cases.length;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  const lines = ['=== 弹窗接线自检（记录器注入，不弹真窗）==='];
  for (const c of result.cases) lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.detail)}`);
  lines.push('', `合计 ${result.total} 条，通过 ${result.pass}，失败 ${result.total - result.pass}`);
  fs.writeFileSync(outPath.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
}

async function runPopupRenderTest({ outPath, flags, realPopupDeps, heartbeat }) {
  const { ReminderPopup, dryRunDeps } = require('./popup-core');
  const { resolvePopupText } = require('./popup-texts');
  const result = { generatedAt: new Date().toISOString(), demo: '真建一次窗读 DOM 文本，然后关掉' };
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const timeKey = `${p2(now.getHours())}:${p2(now.getMinutes())}`;
  const reminder = { id: 'render-test', time: timeKey, label: '渲染自检', enabled: 1, message: '自检消息行', hint: '', greeting: '' };
  const texts = resolvePopupText(null, timeKey, reminder, now);
  if (flags['popup-demo-texts']) {
    try {
      const demoSpec = JSON.parse(fs.readFileSync(path.resolve(String(flags['popup-demo-texts'])), 'utf8'));
      if (demoSpec.greeting) texts.greeting = String(demoSpec.greeting);
      if (demoSpec.message) texts.message = String(demoSpec.message);
      if (demoSpec.hint != null) texts.hint = String(demoSpec.hint);
      if (demoSpec.footer) texts.footer = String(demoSpec.footer);
      result.demoTexts = demoSpec;
    } catch (e) { result.demoTextsError = e.message; }
  }

  const recLog = [];
  const recDeps = dryRunDeps(recLog);
  const real = realPopupDeps();
  real.onEvent = (e) => {
    const d = e.detail || {};
    if (e.kind === 'countdown.started') heartbeat(`[render-test] 弹窗倒计时开始 ${Math.round((d.ms || 0) / 1000)} 秒`);
    else if (e.kind === 'countdown.tick') { if (d.n % 2 === 0) heartbeat(`[render-test] 弹窗倒计时剩 ${d.remainingSec} 秒`); }
    else if (e.kind === 'popup.autoClosed') heartbeat('[render-test] 弹窗倒计时到 0 → 自动关窗');
    else if (e.kind === 'popup.closed') heartbeat(`[render-test] 弹窗关闭（${d.reason}）`);
    else heartbeat(`[render-test] 弹窗事件 ${e.kind}`);
  };
  const popupInst = new ReminderPopup(
    { ...real, clipboard: recDeps.clipboard, shell: recDeps.shell },
    { countdownMs: 4000 }
  );
  popupInst.show({ timeKey, reminder, texts, reason: 'due' });

  const w = popupInst.current;
  let domText = null;
  let domErr = null;
  try {
    await new Promise((resolve) => {
      if (!w || !w.webContents) return resolve();
      if (w.webContents.isLoading()) w.webContents.once('did-finish-load', resolve);
      else resolve();
      setTimeout(resolve, 4000);
    });
    await sleep(300);
    domText = await w.webContents.executeJavaScript('window.__popupText()');
    try {
      const shot = process.env.WG_POPUP_SHOT;
      if (shot) {
        const img = await w.webContents.capturePage();
        fs.mkdirSync(path.dirname(shot), { recursive: true });
        fs.writeFileSync(shot, img.toPNG());
        result.shot = shot;
      }
    } catch (e) { result.shotError = e.message; }
  } catch (e) { domErr = e.message; }

  result.timeKey = timeKey;
  result.textsFromResolver = texts;
  result.domText = domText;
  result.domError = domErr;
  result.diagUrl = w && w._diagUrl ? w._diagUrl : null;
  result.diagTexts = w && w._diagTexts ? w._diagTexts : null;
  try {
    if (w && !w.isDestroyed()) {
      result.pageUrl = await w.webContents.executeJavaScript('location.search');
    }
  } catch { /* ignore */ }
  result.cases = [];
  const C = (name, pass, detail) => result.cases.push({ name, pass, detail });

  C('卡片渲染出 greeting（与 resolvePopupText 一致）',
    !!domText && domText.greeting === texts.greeting,
    { dom: domText && domText.greeting, expected: texts.greeting });
  C('卡片渲染出 message', !!domText && domText.message === texts.message,
    { dom: domText && domText.message, expected: texts.message });
  C('卡片渲染出 hint', !!domText && domText.hint === texts.hint,
    { dom: domText && domText.hint, expected: texts.hint });
  C('卡片渲染出 footer', !!domText && domText.footer === texts.footer,
    { dom: domText && domText.footer, expected: texts.footer });
  C('两个按钮文案正确',
    !!domText && domText.buttonOpen === texts.buttonOpen && domText.buttonLater === texts.buttonLater,
    { open: domText && domText.buttonOpen, later: domText && domText.buttonLater });
  C('卡片真的可见且有尺寸（不是空壳）',
    !!domText && domText.cardVisible === true && domText.cardBox.w > 300 && domText.cardBox.h > 400,
    { cardVisible: domText && domText.cardVisible, cardBox: domText && domText.cardBox });

  let afterClick = null;
  let afterTick = null;
  let windowClosedAfterCountdown = null;
  try {
    await w.webContents.executeJavaScript("document.getElementById('btn-open').click(); 'clicked'");
    await popupInst.confirmOpen();
    await sleep(250);
    afterClick = await w.webContents.executeJavaScript('window.__popupText()');
    try {
      const shot = process.env.WG_POPUP_SHOT_DURING;
      if (shot) {
        const img = await w.webContents.capturePage();
        fs.mkdirSync(path.dirname(shot), { recursive: true });
        fs.writeFileSync(shot, img.toPNG());
        result.shotDuringCountdown = shot;
      }
    } catch (e) { result.shotDuringError = e.message; }
    await sleep(1500);
    afterTick = await w.webContents.executeJavaScript('window.__popupText()');
    try {
      const shot2 = process.env.WG_POPUP_SHOT_TICK;
      if (shot2) {
        const img2 = await w.webContents.capturePage();
        fs.mkdirSync(path.dirname(shot2), { recursive: true });
        fs.writeFileSync(shot2, img2.toPNG());
        result.shotCounting = shot2;
      }
    } catch (e) { result.shotCountingError = e.message; }
  } catch (e) { result.clickError = e.message; }

  C('② 点下去**立刻**有反馈：按钮变禁用 + 卡片出现状态文案',
    !!afterClick && afterClick.buttonOpenDisabled === true && afterClick.buttonLaterDisabled === true
      && afterClick.statusVisible === true
      && /(秒后自动关闭|已确认，正在准备)/.test(afterClick.statusText || ''),
    { openDisabled: afterClick && afterClick.buttonOpenDisabled, laterDisabled: afterClick && afterClick.buttonLaterDisabled, status: afterClick && afterClick.statusText, visible: afterClick && afterClick.statusVisible });
  C('② 倒计时**真的在递减**（DOM 文本从 4 数到 3）',
    !!afterClick && !!afterTick && afterClick.statusText !== afterTick.statusText
      && /3 秒后自动关闭/.test(afterTick.statusText || ''),
    { first: afterClick && afterClick.statusText, later: afterTick && afterTick.statusText });

  await sleep(4000);
  try { windowClosedAfterCountdown = w.webContents.isDestroyed(); } catch { windowClosedAfterCountdown = true; }
  C('② 倒计时到 0 → 窗口**真的自动关闭**（不需要用户再点）',
    windowClosedAfterCountdown === true,
    { webContentsDestroyed: windowClosedAfterCountdown });

  try { if (w && !w.isDestroyed()) w.close(); } catch { /* ignore */ }
  result.pass = result.cases.filter((c) => c.pass).length;
  result.total = result.cases.length;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  const lines = ['=== 弹窗渲染自检（真建窗读 DOM）==='];
  for (const c of result.cases) lines.push(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n      ${JSON.stringify(c.detail)}`);
  lines.push('', `合计 ${result.total} 条，通过 ${result.pass}，失败 ${result.total - result.pass}`);
  fs.writeFileSync(outPath.replace(/\.json$/, '.log'), lines.join('\r\n') + '\r\n', 'utf8');
}

module.exports = {
  pngHealth,
  captureTo,
  writeBootReport,
  runProbeMode,
  runShotAllMode,
  runShotMode,
  runPopupSelfTest,
  runPopupRenderTest,
};

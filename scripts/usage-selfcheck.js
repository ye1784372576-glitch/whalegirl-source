'use strict';

/* ===========================================================================
   用机统计集成自检（MyTimeManager 移植闭环验证）
   ===========================================================================
   覆盖：
     1. AppClassifier 分类优先级 / 短关键字边界 / 桌面噪音过滤 / 浏览器网站提取
     2. UsageTracker 空闲停表 / 自身进程排除 / 5s 批量落库 & 暂停/停止零丢秒
     3. UsageStore 真库只读闸门 / 概览 / 24h 时间线 / 7天趋势 / 日周月历史查询
     4. AwImporter 重叠 AFK 区间合并 / 交集裁剪 / 跨天分钟切分 / 二次导入去重防翻倍
     5. 原生窗口助手 wg-window-watch.exe --once 实机调用
   =========================================================================== */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const classifier = require('../app-classifier');
const { UsageStore, REAL_DB, todayLocal, addDays } = require('../usage-store');
const { UsageTracker } = require('../usage-tracker');
const { createLocalSource } = require('../local-source');
const awImporter = require('../aw-importer');

const results = [];
const C = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail: String(detail || '') });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-usage-test-'));

(async () => {
try {
  // ── 1. 分类与噪音过滤 ───────────────────────────────────────────────
  C('分类：qqmusic 命中 Media 而非 Communication', classifier.classify('qqmusic') === 'Media');
  C('分类：qq 命中 Communication', classifier.classify('QQ') === 'Communication');
  C('分类：短键 et 不误伤 netease', classifier.classify('netease') === 'Other');
  C('分类：wps 与 wpspdf 均命中 Office', classifier.classify('wps') === 'Office' && classifier.classify('wpspdf') === 'Office');
  C('分类：Code / WindowsTerminal 命中 Development', classifier.classify('Code') === 'Development' && classifier.classify('WindowsTerminal') === 'Development');
  C('分类：msedge / chrome 命中 Browser', classifier.classify('msedge') === 'Browser' && classifier.classify('chrome') === 'Browser');
  C('分类：steam / genshin / java 命中 Game', classifier.classify('steam') === 'Game' && classifier.classify('GenshinImpact') === 'Game' && classifier.classify('java') === 'Game');

  C('噪音过滤：explorer 空标题/Program Manager/桌面/托盘溢出',
    classifier.isDesktopShellNoise('explorer', '') === true
    && classifier.isDesktopShellNoise('explorer', 'Program Manager') === true
    && classifier.isDesktopShellNoise('explorer', '桌面') === true
    && classifier.isDesktopShellNoise('explorer', '系统托盘溢出窗口') === true
    && classifier.isDesktopShellNoise('explorer', '下载 - 文件资源管理器') === false);

  C('网站提取：按 " - " 取首段',
    classifier.extractWebsite('Google Gemini - 个人 - Microsoft Edge') === 'Google Gemini');

  C('显示名：跳过 Windows 泛化 ProductName',
    classifier.resolveDisplayName({
      processName: 'notepad',
      exeName: 'notepad.exe',
      productName: 'Microsoft® Windows® Operating System',
      fileDescription: '记事本',
    }) === '记事本');

  // ── 2. 真库只读写闸门 ───────────────────────────────────────────────
  if (fs.existsSync(REAL_DB)) {
    const roStore = new UsageStore(REAL_DB, { allowRealWrite: false });
    C('真库未传 allowRealWrite 时强制只读', roStore.readonly === true);
    const wr = roStore.flushBatch([{ appName: 'X', processName: 'x', category: 'Other', website: '', recordDate: '2026-01-01', seconds: 10 }], []);
    C('真库只读拒绝写入且返回 readonly', wr.ok === false && wr.code === 'readonly', wr.code);
    roStore.close();
  } else {
    C('真库路径存在检查（跳过）', true, 'skip missing REAL_DB');
  }

  // ── 3. UsageTracker + UsageStore 端到端 ─────────────────────────────
  const testDbPath = path.join(tmpDir, 'wg-test.sqlite');
  const store = new UsageStore(testDbPath, { readonly: false });
  C('建表：app_usage_logs & app_minute_usage 就绪', store.hasTables() === true);

  const today = todayLocal();
  const yday = addDays(today, -1);
  const tracker = new UsageTracker({
    storage: store,
    idleThresholdSec: 300,
    selfPid: 99999,
    getSelfPids: () => new Set([88888]),
    manual: true,
  });
  const baseTs = new Date(`${today}T10:00:00`).getTime();
  tracker.start(baseTs);

  // 空闲样品：idleMs >= 300s 不计入
  const rIdle = tracker.processSample({ ts: baseTs, pid: 1001, idleMs: 305000, proc: 'Code', exe: 'Code.exe', title: 'test' }, 1);
  C('Tracker：空闲超过阈值不计数', rIdle.recorded === false && rIdle.reason === 'idle' && tracker.status().isIdle === true);

  // 自身进程（主进程 & 渲染进程）：不计入
  const rSelf = tracker.processSample({ ts: baseTs + 1000, pid: 99999, idleMs: 0, proc: 'electron', exe: 'electron.exe', title: '小督' }, 1);
  const rSelfChild = tracker.processSample({ ts: baseTs + 2000, pid: 88888, idleMs: 0, proc: 'electron', exe: 'electron.exe', title: '小督' }, 1);
  C('Tracker：跳过小督自身主/子进程', !rSelf.recorded && !rSelfChild.recorded);

  // 桌面噪音：不计入
  const rNoise = tracker.processSample({ ts: baseTs + 3000, pid: 1002, idleMs: 0, proc: 'explorer', exe: 'explorer.exe', title: 'Program Manager' }, 1);
  C('Tracker：跳过桌面空壳噪音', !rNoise.recorded && rNoise.reason === 'desktop_noise');

  // 有效采样：Edge 浏览器 + VS Code（连续 5 秒以上触发自动 flush + pause 强制 flush）
  for (let i = 0; i < 4; i += 1) {
    tracker.processSample({
      ts: baseTs + 4000 + i * 1000,
      pid: 2001,
      idleMs: 200,
      proc: 'msedge',
      exe: 'msedge.exe',
      title: 'DeepSeek - Microsoft Edge',
    }, 15); // 4 * 15 = 60s（用步长加快验证分钟聚合）
  }
  tracker.processSample({
    ts: baseTs + 10000,
    pid: 2002,
    idleMs: 100,
    proc: 'Code',
    exe: 'Code.exe',
    title: 'screen.js - WhaleGirl.Web - Visual Studio Code',
  }, 30);
  tracker.pause(); // 暂停必须立即 flush，不丢内存秒数
  C('Tracker：pause 后内存中待写秒数归零（已全部落库）', tracker.status().pendingSec === 0 && tracker.status().paused === true);

  const ov1 = store.getOverview({ date: today });
  C('UsageStore：今日汇总时长 = 90s（Edge 60 + VSCode 30）',
    Math.round(ov1.todayTotalSeconds) === 90 && ov1.apps.length === 2,
    `total=${ov1.todayTotalSeconds} apps=${ov1.apps.length}`);
  const edgeItem = ov1.apps.find((a) => a.appName === 'Microsoft Edge');
  C('UsageStore：浏览器网站明细准确抽出 DeepSeek',
    !!(edgeItem && edgeItem.websites[0] && edgeItem.websites[0].website === 'DeepSeek' && Math.round(edgeItem.websites[0].totalSeconds) === 60));

  // 写入一条昨天的记录验证 24h 时间线 & 周/月历史
  store.flushBatch(
    [{ appName: 'Visual Studio Code', processName: 'Code', category: 'Development', website: '', recordDate: yday, seconds: 1800 }],
    [
      { recordDate: yday, minuteOfDay: 540, appName: 'Visual Studio Code', seconds: 60 },
      { recordDate: yday, minuteOfDay: 545, appName: 'Visual Studio Code', seconds: 60 },
    ]
  );
  const yTl = store.getDayTimeline(yday);
  C('UsageStore：时间线正确识别活跃段 + 中间 4 分钟离开空隙',
    yTl.firstMinute === 540 && yTl.lastMinute === 545 && yTl.segments.length === 3 && yTl.segments[1].isIdleGap === true && yTl.segments[1].minutes === 4,
    JSON.stringify(yTl.segments.map((s) => [s.startMinute, s.endMinute, s.isIdleGap])));

  const hWeek = store.getHistory({ mode: 'week', anchorDate: today });
  C('UsageStore：周历史合计 = 1890s', Math.round(hWeek.totalSeconds) === 1890, hWeek.totalSeconds);

  // ── 4. AwImporter 重叠 AFK + 去重防翻倍 ─────────────────────────────
  const awFakePath = path.join(tmpDir, 'aw-fake.sqlite');
  const awDb = new DatabaseSync(awFakePath);
  awDb.exec(`
    CREATE TABLE bucketmodel (key INTEGER PRIMARY KEY, id TEXT, type TEXT, client TEXT);
    CREATE TABLE eventmodel (id INTEGER PRIMARY KEY AUTOINCREMENT, bucket_id INTEGER, timestamp TEXT, duration REAL, datastr TEXT);
  `);
  awDb.prepare("INSERT INTO bucketmodel VALUES (1, 'aw-watcher-window_t', 'currentwindow', 'aw-watcher-window')").run();
  awDb.prepare("INSERT INTO bucketmodel VALUES (2, 'aw-watcher-afk_t', 'afkstatus', 'aw-watcher-afk')").run();

  const dTwoAgo = addDays(today, -2);
  // 构造两天前的两条重叠 not-afk 心跳：[09:00..09:10] 与 [09:05..09:20] -> 合并后应严格为 20 分钟 (1200s)
  const isoAt = (dayStr, h, m) => new Date(`${dayStr}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`).toISOString();
  const insEv = awDb.prepare('INSERT INTO eventmodel (bucket_id, timestamp, duration, datastr) VALUES (?, ?, ?, ?)');
  insEv.run(2, isoAt(dTwoAgo, 9, 0), 600, JSON.stringify({ status: 'not-afk' }));
  insEv.run(2, isoAt(dTwoAgo, 9, 5), 900, JSON.stringify({ status: 'not-afk' }));
  // 窗口事件跨越 [09:00..09:30]，但 not-afk 到 09:20 就结束 -> 交集应只计 1200s，不计后 10 分钟挂机
  insEv.run(1, isoAt(dTwoAgo, 9, 0), 1800, JSON.stringify({ app: 'msedge.exe', title: 'Google Gemini - Microsoft Edge' }));
  // 噪音进程不应被导入
  insEv.run(1, isoAt(dTwoAgo, 9, 0), 300, JSON.stringify({ app: 'lockapp.exe', title: '锁屏' }));
  // 今天凌晨 01:00..01:05 有一段，测试今天截断在实时起始分钟（10:00）前能导入而不碰 10:00 实时段
  insEv.run(2, isoAt(today, 1, 0), 300, JSON.stringify({ status: 'not-afk' }));
  insEv.run(1, isoAt(today, 1, 0), 300, JSON.stringify({ app: 'Code.exe', title: 'demo.js - Visual Studio Code' }));
  awDb.close();

  const imp1 = awImporter.importHistory(store, { source: 'aw', filePath: awFakePath, mode: 'fill-missing' });
  const twoAgoStats = store.getDateAppsDetailed(dTwoAgo);
  C('AwImporter：重叠 not-afk 合并 + 挂机剔除 → 两天前精确 = 1200s（绝不倍增）',
    imp1.ok === true && Math.round(twoAgoStats.totalSeconds) === 1200,
    `sec=${twoAgoStats.totalSeconds}`);

  const todayAfterImp1 = store.getDateAppsDetailed(today).totalSeconds;
  C('AwImporter：今日实时段前补录不覆盖已有 90s（合计 = 90 + 300 = 390s）',
    Math.round(todayAfterImp1) === 390,
    `today=${todayAfterImp1}`);

  // 再次点导入（同一源，fill-missing）必须全部去重跳过，不能翻倍！
  const imp2 = awImporter.importHistory(store, { source: 'aw', filePath: awFakePath, mode: 'fill-missing' });
  const twoAgoAfter2 = store.getDateAppsDetailed(dTwoAgo).totalSeconds;
  const todayAfterImp2 = store.getDateAppsDetailed(today).totalSeconds;
  C('AwImporter：二次导入完全幂等（跳过不翻倍）',
    imp2.ok === true && imp2.skippedAll === true && Math.round(twoAgoAfter2) === 1200 && Math.round(todayAfterImp2) === 390,
    `twoAgo=${twoAgoAfter2} today=${todayAfterImp2}`);

  // 覆盖重算模式：非今日日期精确重建，仍不翻倍！
  const imp3 = awImporter.importHistory(store, { source: 'aw', filePath: awFakePath, mode: 'overwrite' });
  const twoAgoAfter3 = store.getDateAppsDetailed(dTwoAgo).totalSeconds;
  C('AwImporter：overwrite 重算两天前仍精确 = 1200s（不叠加）',
    imp3.ok === true && Math.round(twoAgoAfter3) === 1200,
    `twoAgo=${twoAgoAfter3}`);

  // ── 4b. LocalSource 离线观察接口（替代 AW 5600） ─────────────────────
  const localSrc = createLocalSource({ getTracker: () => tracker, getStorage: () => store });
  tracker.resume();
  tracker.processSample({
    ts: baseTs + 30000,
    pid: 2001,
    idleMs: 100,
    proc: 'msedge',
    exe: 'msedge.exe',
    title: 'DeepSeek - Microsoft Edge',
  }, 60);
  const snapActive = await localSrc.snapshot(baseTs + 35000);
  C('LocalSource：离线 snapshot 返回报告工具在前台且累计 2 分钟',
    snapActive.ok === true
      && snapActive.source === 'local'
      && snapActive.afk === 'not-afk'
      && snapActive.foreground && snapActive.foreground.cat === 'report'
      && snapActive.reportTodayMin === 2
      && snapActive.lastReportGapMin === 0,
    JSON.stringify(snapActive));

  const repSec = await localSrc.reportSecondsBetween(baseTs, baseTs + 100000);
  C('LocalSource：reportSecondsBetween 精确统计区间内汇报秒数 >= 60s',
    typeof repSec === 'number' && repSec >= 60,
    `sec=${repSec}`);

  tracker.processSample({ ts: baseTs + 95000, pid: 1001, idleMs: 305000, proc: 'Code', exe: 'Code.exe', title: 'test' }, 1);
  const snapAfk = await localSrc.snapshot(baseTs + 96000);
  C('LocalSource：空闲超阈值时 snapshot 上报 afk（不丢失今日汇报分钟）',
    snapAfk.ok === true && snapAfk.afk === 'afk' && snapAfk.reportTodayMin === 2,
    JSON.stringify(snapAfk));

  tracker.stop();
  const snapStopped = await localSrc.snapshot(baseTs + 97000);
  C('LocalSource：tracker 停止且无 fallbackAw 时返回 local_tracker_inactive 并保留今日 DB 时长',
    snapStopped.ok === false && snapStopped.error === 'local_tracker_inactive' && snapStopped.reportTodayMin === 2,
    JSON.stringify(snapStopped));
  store.close();

  // ── 5. 原生窗口采集助手实机冒烟 ────────────────────────────────────
  const exePath = path.join(__dirname, 'wg-window-watch.exe');
  const wRes = spawnSync(exePath, ['--once'], { encoding: 'utf8', windowsHide: true });
  let wJson = null;
  try { wJson = JSON.parse((wRes.stdout || '').trim()); } catch { /* ignore */ }
  C('原生窗口助手 wg-window-watch.exe --once 返回合法 JSON',
    wRes.status === 0 && wJson && Number.isFinite(wJson.ts) && Number.isFinite(wJson.idleMs),
    (wRes.stdout || '').trim().slice(0, 120));
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
const evDir = path.join(__dirname, '..', '_evidence');
fs.mkdirSync(evDir, { recursive: true });
fs.writeFileSync(
  path.join(evDir, 'usage-selfcheck.log'),
  ['# usage-selfcheck ' + new Date().toISOString(), ...results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name} ${r.detail}`), `SUMMARY ${results.length - failed.length}/${results.length}`].join('\n') + '\n',
  'utf8'
);
console.log(`\n合计 ${results.length} 条，通过 ${results.length - failed.length}，失败 ${failed.length}`);
process.exit(failed.length ? 1 : 0);
})();

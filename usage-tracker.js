'use strict';

/* ===========================================================================
   实时用机采集器（移植自 MyTimeManager ServicesTrackerService.cs）
   ===========================================================================
   职责：
     · 1 秒级监听系统前台窗口（通过轻量助手 scripts/wg-window-watch.exe + GetLastInputInfo）
     · 空闲阈值（默认 300s，可配置 30~7200s）内无键鼠输入则停表，不把挂机算给前台应用
     · 忽略本进程（小督自己界面在前台时不虚增使用时长）、忽略桌面空壳（Program Manager）
     · 内存中累积 UsageLogs + MinuteUsage，每 5 秒、暂停时、退出前批量落库（绝不丢秒）
     · 也可注入 sample 供单测直接驱动，无需真实 Win32 环境
   =========================================================================== */

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const classifier = require('./app-classifier');

const FLUSH_INTERVAL_MS = 5000;
const pad2 = (n) => String(n).padStart(2, '0');

function localDateKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function clampThresholdSec(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 300;
  return Math.max(30, Math.min(7200, n));
}

class UsageTracker {
  /**
   * @param {object} opts
   * @param {object} opts.storage UsageStore 实例
   * @param {number} [opts.idleThresholdSec=300]
   * @param {number} [opts.selfPid=process.pid]
   * @param {()=>Set<number>|number[]} [opts.getSelfPids] 可选：额外需忽略的子进程 PID
   * @param {(msg:string)=>void} [opts.log]
   * @param {(state:object)=>void} [opts.onUpdated] 落库并有新数据时触发
   * @param {(state:object)=>void} [opts.onStateChanged] 启停/空闲状态变化时触发
   * @param {string} [opts.helperPath]
   * @param {boolean} [opts.manual=false] 测试模式下不拉起真实子进程
   */
  constructor(opts = {}) {
    this.storage = opts.storage || null;
    this.idleThresholdSec = clampThresholdSec(opts.idleThresholdSec ?? 300);
    this.selfPid = Number(opts.selfPid) || process.pid;
    this.getSelfPids = typeof opts.getSelfPids === 'function' ? opts.getSelfPids : null;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.onUpdated = typeof opts.onUpdated === 'function' ? opts.onUpdated : () => {};
    this.onStateChanged = typeof opts.onStateChanged === 'function' ? opts.onStateChanged : () => {};
    this.helperPath = opts.helperPath || path.join(__dirname, 'scripts', 'wg-window-watch.exe');
    this.manual = !!opts.manual;

    this._running = false;
    this._paused = false;
    this._isIdle = false;
    this._idleSec = 0;
    this._child = null;
    this._rl = null;
    this._stopping = false;
    this._lastFlushAt = Date.now();
    this._lastStateSig = '';

    this._currentApp = null;
    this._currentCategory = null;
    this._currentWebsite = null;

    this._startedAtMs = null;
    this._lastSampleAtMs = 0;
    this._lastRawApp = null;
    this._lastRawTitle = '';
    this._lastReportAtMs = null;
    this._reportIntervals = []; // [{ start, end }]

    this._pendingUsage = new Map();   // key -> { appName, processName, category, website, recordDate, seconds }
    this._pendingMinutes = new Map(); // key -> { recordDate, minuteOfDay, appName, seconds }
  }

  isSelfPid(pid) {
    if (!pid || pid <= 0) return false;
    if (pid === this.selfPid) return true;
    if (this.getSelfPids) {
      const extra = this.getSelfPids();
      if (extra instanceof Set) return extra.has(pid);
      if (Array.isArray(extra)) return extra.includes(pid);
    }
    return false;
  }

  pendingSecondsTotal() {
    let total = 0;
    for (const v of this._pendingUsage.values()) total += v.seconds;
    return Math.round(total);
  }

  status() {
    return {
      running: this._running,
      paused: this._paused,
      tracking: this._running && !this._paused,
      isIdle: this._isIdle,
      idleSec: this._idleSec,
      idleThresholdSec: this.idleThresholdSec,
      currentApp: this._currentApp,
      currentCategory: this._currentCategory,
      currentWebsite: this._currentWebsite,
      pendingSec: this.pendingSecondsTotal(),
      writable: !!(this.storage && !this.storage.readonly),
    };
  }

  setIdleThreshold(sec) {
    const next = clampThresholdSec(sec);
    if (next === this.idleThresholdSec) return next;
    this.idleThresholdSec = next;
    this.emitStateIfChanged();
    return next;
  }

  start(nowMs = Date.now()) {
    this._paused = false;
    if (this._startedAtMs == null) this._startedAtMs = Number(nowMs) || Date.now();
    if (this._running) {
      this.emitStateIfChanged();
      return this.status();
    }
    this._running = true;
    this._stopping = false;
    this._lastFlushAt = Date.now();
    if (!this.manual) this._spawnWatcher();
    this.emitStateIfChanged();
    return this.status();
  }

  pendingReportSeconds(date = localDateKey()) {
    let total = 0;
    for (const v of this._pendingUsage.values()) {
      if (v.recordDate !== date) continue;
      if (/deepseek/i.test(v.website || '') || /deepseek/i.test(v.appName || '') || /deepseek/i.test(v.processName || '')) {
        total += v.seconds;
      }
    }
    return total;
  }

  observationState(nowMs = Date.now()) {
    return {
      fresh: this._lastSampleAtMs > 0 && (nowMs - this._lastSampleAtMs) <= 120000,
      startedAtMs: this._startedAtMs,
      lastSampleAtMs: this._lastSampleAtMs,
      afk: this._lastSampleAtMs > 0 ? (this._isIdle ? 'afk' : 'not-afk') : 'unknown',
      rawApp: this._lastRawApp,
      rawTitle: this._lastRawTitle,
      lastReportAtMs: this._lastReportAtMs,
    };
  }

  reportSecondsBetween(t0Ms, t1Ms) {
    if (!Number.isFinite(t0Ms) || !Number.isFinite(t1Ms) || t1Ms <= t0Ms) {
      return { covered: false, seconds: 0 };
    }
    let sec = 0;
    for (const iv of this._reportIntervals) {
      const a = Math.max(iv.start, t0Ms);
      const b = Math.min(iv.end, t1Ms);
      if (b > a) sec += (b - a) / 1000;
    }
    const covered = this._startedAtMs != null && this._startedAtMs <= t0Ms && this._lastSampleAtMs > 0;
    return { covered, seconds: sec };
  }

  pause() {
    if (this._paused) return this.status();
    this._paused = true;
    this._killWatcher();
    this.flush();
    this.emitStateIfChanged();
    return this.status();
  }

  resume() {
    if (!this._paused && this._running) return this.status();
    this._paused = false;
    this._running = true;
    this._stopping = false;
    this._lastFlushAt = Date.now();
    if (!this.manual && !this._child) this._spawnWatcher();
    this.emitStateIfChanged();
    return this.status();
  }

  togglePause() {
    return this._paused ? this.resume() : this.pause();
  }

  stop() {
    this._stopping = true;
    this._running = false;
    this._killWatcher();
    const res = this.flush();
    this.emitStateIfChanged();
    return res;
  }

  emitStateIfChanged() {
    const st = this.status();
    const sig = `${st.tracking}|${st.paused}|${st.isIdle}|${st.idleThresholdSec}|${st.currentApp || ''}|${st.currentCategory || ''}`;
    if (sig !== this._lastStateSig) {
      this._lastStateSig = sig;
      try { this.onStateChanged(st); } catch { /* ignore */ }
    }
  }

  _spawnWatcher() {
    if (this._child || this._stopping || this._paused) return;
    if (!fs.existsSync(this.helperPath)) {
      this.log(`[usage] 找不到窗口采集助手：${this.helperPath}`);
      return;
    }
    try {
      const child = spawn(this.helperPath, [
        `--parent-pid=${this.selfPid}`,
        '--interval-ms=1000',
      ], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._child = child;
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this._rl = rl;
      rl.on('line', (line) => {
        if (!line || !line.trim() || this._paused || !this._running) return;
        try {
          const sample = JSON.parse(line);
          this.processSample(sample);
        } catch { /* 忽略半行/格式异常 */ }
      });
      child.stderr.on('data', (buf) => {
        const msg = String(buf || '').trim();
        if (msg) this.log(`[usage-helper] ${msg.slice(0, 160)}`);
      });
      child.on('exit', (code) => {
        if (this._child === child) this._child = null;
        if (this._rl) { try { this._rl.close(); } catch { /* ignore */ } this._rl = null; }
        if (!this._stopping && !this._paused && this._running) {
          this.log(`[usage] 窗口采集助手意外退出（code=${code}），3 秒后尝试重启`);
          const t = setTimeout(() => {
            if (!this._stopping && !this._paused && this._running && !this._child) this._spawnWatcher();
          }, 3000);
          if (t.unref) t.unref();
        }
      });
    } catch (e) {
      this.log(`[usage] 启动窗口采集助手失败：${e.message}`);
    }
  }

  _killWatcher() {
    if (this._rl) { try { this._rl.close(); } catch { /* ignore */ } this._rl = null; }
    if (this._child) {
      const c = this._child;
      this._child = null;
      try { c.kill(); } catch { /* ignore */ }
    }
  }

  /**
   * 处理一帧采样（默认按 1 秒步进；支持单测注入固定时间戳与窗口信息）。
   * @param {object} sample { ts?, pid, idleMs, proc, exe, prod, desc, title }
   * @param {number} [stepSeconds=1]
   */
  processSample(sample, stepSeconds = 1) {
    if (!this._running || this._paused || !sample) return { recorded: false, reason: 'inactive' };
    const now = sample.ts ? new Date(sample.ts) : new Date();
    const nowMs = now.getTime();
    this._lastSampleAtMs = nowMs;
    const idleMs = Math.max(0, Number(sample.idleMs) || 0);
    this._idleSec = Math.floor(idleMs / 1000);
    this._isIdle = idleMs >= this.idleThresholdSec * 1000;

    if (this._isIdle) {
      this._currentApp = null;
      this._currentCategory = null;
      this._currentWebsite = null;
      this.flushIfDue(nowMs);
      this.emitStateIfChanged();
      return { recorded: false, reason: 'idle' };
    }

    const pid = Number(sample.pid);
    if (!Number.isFinite(pid) || pid <= 0) {
      this._currentApp = null;
      this._currentCategory = null;
      this._currentWebsite = null;
      this.flushIfDue(nowMs);
      this.emitStateIfChanged();
      return { recorded: false, reason: 'no_window' };
    }

    if (this.isSelfPid(pid)) {
      this._currentApp = '小督';
      this._currentCategory = 'Other';
      this._currentWebsite = null;
      this._lastRawApp = 'electron.exe';
      this._lastRawTitle = '小督';
      this.flushIfDue(nowMs);
      this.emitStateIfChanged();
      return { recorded: false, reason: 'self' };
    }

    const processName = String(sample.proc || '').trim();
    if (!processName) {
      this.flushIfDue(nowMs);
      return { recorded: false, reason: 'no_proc' };
    }

    const windowTitle = String(sample.title || '');
    if (classifier.isDesktopShellNoise(processName, windowTitle)) {
      this._currentApp = null;
      this._currentCategory = null;
      this._currentWebsite = null;
      this._lastRawApp = 'explorer.exe';
      this._lastRawTitle = windowTitle;
      this.flushIfDue(nowMs);
      this.emitStateIfChanged();
      return { recorded: false, reason: 'desktop_noise' };
    }

    const exeName = String(sample.exe || `${processName}.exe`).toLowerCase();
    const displayName = classifier.resolveDisplayName({
      processName,
      exeName,
      productName: sample.prod,
      fileDescription: sample.desc,
    });
    const category = classifier.classify(processName);
    const website = classifier.isBrowser(exeName, processName)
      ? classifier.extractWebsite(windowTitle)
      : '';

    this._currentApp = displayName;
    this._currentCategory = category;
    this._currentWebsite = website || null;
    this._lastRawApp = exeName;
    this._lastRawTitle = windowTitle;

    const sec = Math.max(0.1, Number(stepSeconds) || 1);
    if (/deepseek/i.test(windowTitle) || /deepseek/i.test(processName)) {
      const segEnd = nowMs + sec * 1000;
      this._lastReportAtMs = segEnd;
      const prevIv = this._reportIntervals[this._reportIntervals.length - 1];
      if (prevIv && nowMs <= prevIv.end + 2500) {
        prevIv.end = Math.max(prevIv.end, segEnd);
      } else {
        this._reportIntervals.push({ start: nowMs, end: segEnd });
      }
      const cutoff = nowMs - 48 * 3600000;
      while (this._reportIntervals.length && this._reportIntervals[0].end < cutoff) {
        this._reportIntervals.shift();
      }
    }

    const recordDate = localDateKey(now);
    const minuteOfDay = now.getHours() * 60 + now.getMinutes();

    const uKey = `${processName.toLowerCase()}\0${website}\0${recordDate}`;
    const prevU = this._pendingUsage.get(uKey);
    if (prevU) {
      prevU.seconds += sec;
      prevU.appName = displayName;
      prevU.category = category;
    } else {
      this._pendingUsage.set(uKey, {
        appName: displayName,
        processName,
        category,
        website,
        recordDate,
        seconds: sec,
      });
    }

    const mKey = `${recordDate}\0${minuteOfDay}\0${displayName}`;
    const prevM = this._pendingMinutes.get(mKey);
    if (prevM) prevM.seconds += sec;
    else this._pendingMinutes.set(mKey, { recordDate, minuteOfDay, appName: displayName, seconds: sec });

    this.flushIfDue(now.getTime());
    this.emitStateIfChanged();
    return {
      recorded: true,
      appName: displayName,
      processName,
      category,
      website,
      recordDate,
      minuteOfDay,
    };
  }

  flushIfDue(nowMs = Date.now()) {
    if (nowMs - this._lastFlushAt < FLUSH_INTERVAL_MS) return null;
    return this.flush(nowMs);
  }

  flush(nowMs = Date.now()) {
    this._lastFlushAt = nowMs;
    if (this._pendingUsage.size === 0 && this._pendingMinutes.size === 0) {
      return { ok: true, usageCount: 0, minuteCount: 0 };
    }
    const usageEntries = [...this._pendingUsage.values()];
    const minuteEntries = [...this._pendingMinutes.values()];
    this._pendingUsage.clear();
    this._pendingMinutes.clear();

    if (!this.storage) return { ok: false, reason: 'no_storage' };
    try {
      const r = this.storage.flushBatch(usageEntries, minuteEntries);
      if (r && r.ok) {
        try { this.onUpdated(this.status()); } catch { /* ignore */ }
      }
      return r;
    } catch (e) {
      this.log(`[usage] flush 失败：${e.message}`);
      return { ok: false, error: e.message };
    }
  }
}

module.exports = { UsageTracker, clampThresholdSec, localDateKey };

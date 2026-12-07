'use strict';

/* ===========================================================================
   decision_log：把「问了什么、答了什么、结果如何」落成表
   ===========================================================================
   为什么这张表是赛题三的命门：没有它，「进化」就不可证明——
   智能体下次看到的上下文里，必须有「上次催完他动没动」这一条。

   写保护（对齐仓库红线）：库路径是真库且未显式 allowWrite 时，**连可写连接都不建**。
   =========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const REAL_DB = path.join('D:\\dsh\\WhaleGirl\\state\\whalegirl.sqlite');
const isRealDb = (p) => {
  try { return fs.realpathSync(p).toLowerCase() === fs.realpathSync(REAL_DB).toLowerCase(); }
  catch { return path.resolve(p).toLowerCase() === path.resolve(REAL_DB).toLowerCase(); }
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS decision_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT    NOT NULL,
  point_key     TEXT    NOT NULL,
  context_json  TEXT    NOT NULL,
  decision_json TEXT    NOT NULL,
  send          INTEGER NOT NULL,
  source        TEXT    NOT NULL,
  outcome       TEXT,
  latency_ms    INTEGER,
  error         TEXT,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_log_at ON decision_log(at);
CREATE INDEX IF NOT EXISTS idx_decision_log_point ON decision_log(point_key);
CREATE INDEX IF NOT EXISTS idx_decision_log_outcome ON decision_log(outcome);
`;

function open(dbPath, opts = {}) {
  const writable = !!opts.allowWrite && (!isRealDb(dbPath) || opts.allowRealWrite === true);
  const db = new DatabaseSync(dbPath, { readOnly: !writable });
  try { db.exec('PRAGMA busy_timeout = 4000'); } catch { /* 忽略 */ }
  if (writable) {
    try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略 */ }
    db.exec(SCHEMA);
  }
  return { db, writable };
}

function ensureTable(db) { db.exec(SCHEMA); }

/** 追加一条决策记录 */
function append(db, rec) {
  const now = new Date().toISOString();
  const decision = rec.decision || {};
  db.prepare(`INSERT INTO decision_log
    (at, point_key, context_json, decision_json, send, source, outcome, latency_ms, error, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    String(rec.at || ''),
    String(rec.pointKey || ''),
    JSON.stringify(rec.context || {}),
    JSON.stringify(decision),
    decision.send ? 1 : 0,
    String(rec.source || 'unknown'),
    rec.outcome == null ? null : String(rec.outcome),
    Number.isFinite(rec.latencyMs) ? rec.latencyMs : null,
    rec.error ? String(rec.error) : null,
    now,
    now,
  );
}

/** 事后回填结果（'hit' | 'miss' | 'unknown'），按点键 */
function resolveOutcome(db, pointKey, outcome) {
  const now = new Date().toISOString();
  const info = db.prepare('UPDATE decision_log SET outcome=?, updated_at=? WHERE point_key=? AND outcome IS NULL').run(String(outcome), now, String(pointKey));
  return info.changes;
}

/** 待回填：已发送、结果还空着、且已经过了观察窗口的记录 */
function pending(db, beforeIso, limit = 200) {
  return db.prepare(`SELECT at, point_key FROM decision_log
      WHERE send=1 AND outcome IS NULL AND at < ?
      ORDER BY id LIMIT ?`).all(String(beforeIso), limit);
}

/** 最近 n 条（按时间倒序），供「上次结果」喂回上下文与自检用 */
function recent(db, n = 5) {
  return db.prepare('SELECT at, point_key, send, source, outcome, latency_ms, error FROM decision_log ORDER BY id DESC LIMIT ?').all(n);
}

/** 汇总：发送数 / 命中数 / 转化率 / 回退率 */
function stats(db) {
  const row = db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN send=1 THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN source='fallback' THEN 1 ELSE 0 END) AS fallbacks,
      SUM(CASE WHEN send=1 AND outcome='hit' THEN 1 ELSE 0 END) AS hits,
      SUM(CASE WHEN send=1 AND outcome='miss' THEN 1 ELSE 0 END) AS misses
    FROM decision_log`).get();
  const rate = (a, b) => (b ? +(100 * a / b).toFixed(1) : 0);
  return { ...row, convRate: rate(row.hits || 0, row.sent || 0), fallbackRate: rate(row.fallbacks || 0, row.total || 0) };
}

module.exports = { open, ensureTable, append, resolveOutcome, pending, recent, stats, SCHEMA, REAL_DB, isRealDb };

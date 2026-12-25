// SQLite 持久化层（Node 内置 node:sqlite，零第三方依赖）
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'data', 'workbench.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');

const norm = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
export const all = (sql, ...p) => db.prepare(sql).all(...p.map(norm));
export const get = (sql, ...p) => db.prepare(sql).get(...p.map(norm));
export const run = (sql, ...p) => db.prepare(sql).run(...p.map(norm));

/** 同步事务（单进程 + SQLite 写锁 => 原子；BEGIN IMMEDIATE 防并发写入交错） */
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS connectors(
  connector_id TEXT PRIMARY KEY, platform TEXT NOT NULL, connector_type TEXT, collection_mode TEXT,
  endpoint TEXT, auth_mode TEXT, rate_limit_per_minute INTEGER, enabled INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS assets(
  asset_id TEXT PRIMARY KEY, asset_type TEXT NOT NULL, asset_name TEXT NOT NULL, brand_id TEXT NOT NULL,
  brand_name TEXT, industry TEXT, official_domain TEXT, reference_claim TEXT, active INTEGER, tenant_id TEXT);
CREATE TABLE IF NOT EXISTS intents(
  intent_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, intent_type TEXT, question TEXT, scenario TEXT, language TEXT);
CREATE TABLE IF NOT EXISTS expected_tasks(
  task_key TEXT PRIMARY KEY, asset_id TEXT NOT NULL, brand_id TEXT, tenant_id TEXT, intent_id TEXT,
  platform TEXT NOT NULL, business_date TEXT NOT NULL, question TEXT, analysis_due_at TEXT, priority TEXT,
  UNIQUE(asset_id, platform, business_date));
CREATE TABLE IF NOT EXISTS task_attempts(
  attempt_id TEXT PRIMARY KEY, task_key TEXT NOT NULL, attempt_no INTEGER NOT NULL, state TEXT NOT NULL,
  queued_at TEXT, started_at TEXT, finished_at TEXT, retry_count INTEGER DEFAULT 0, error_code TEXT,
  error_message TEXT, worker_id TEXT, source_mode TEXT, dedup_flag INTEGER DEFAULT 0,
  UNIQUE(task_key, attempt_no));
CREATE INDEX IF NOT EXISTS ix_attempts_task ON task_attempts(task_key);
CREATE TABLE IF NOT EXISTS collection_records(
  capture_id TEXT PRIMARY KEY, task_key TEXT NOT NULL, asset_id TEXT, platform TEXT, business_date TEXT,
  intent_id TEXT, question TEXT, raw_answer TEXT, source_url TEXT, source_kind TEXT, captured_at TEXT,
  http_status INTEGER, payload_valid INTEGER, attempt_id TEXT);
CREATE INDEX IF NOT EXISTS ix_cap_task ON collection_records(task_key);
CREATE TABLE IF NOT EXISTS analysis_results(
  result_id TEXT PRIMARY KEY, task_key TEXT NOT NULL, capture_id TEXT, model_mode TEXT, model_name TEXT,
  brand_mentioned INTEGER, recommended INTEGER, sentiment TEXT, citation_urls TEXT, evidence_text TEXT,
  summary TEXT, risk_flags TEXT, analyzed_at TEXT, result_version INTEGER NOT NULL,
  validation_status TEXT, validation_errors TEXT, error_message TEXT, attempt_id TEXT,
  competitors_mentioned TEXT, comparison_signals TEXT,
  UNIQUE(task_key, result_version));
CREATE INDEX IF NOT EXISTS ix_res_task ON analysis_results(task_key);
CREATE TABLE IF NOT EXISTS geo_recommendations(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_key TEXT NOT NULL, model_mode TEXT NOT NULL, model_name TEXT,
  priority TEXT, gap_diagnosis TEXT, content_actions TEXT, target_keywords TEXT, authority_sources TEXT,
  grounded_evidence TEXT, validation_status TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS ix_geo_rec_task ON geo_recommendations(task_key);
CREATE TABLE IF NOT EXISTS metric_snapshots(
  brand_id TEXT, platform TEXT, business_date TEXT, expected_tasks INTEGER, reported_completed INTEGER,
  reported_mention_rate REAL, generated_at TEXT, PRIMARY KEY(brand_id, platform, business_date));
CREATE TABLE IF NOT EXISTS recovery_fixtures(
  task_key TEXT PRIMARY KEY, recovery_mode TEXT, raw_answer TEXT, source_url TEXT, expected_mentioned INTEGER, notes TEXT);
CREATE TABLE IF NOT EXISTS audit_runs(
  run_id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, as_of TEXT, summary TEXT, anomalies TEXT);
CREATE TABLE IF NOT EXISTS repair_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_key TEXT, action TEXT, attempt_id TEXT, status TEXT,
  before_state TEXT, after_state TEXT, detail TEXT, created_at TEXT, finished_at TEXT);
CREATE TABLE IF NOT EXISTS import_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, imported_at TEXT, report TEXT);
`;
db.exec(SCHEMA);

// 平滑迁移：为已有数据库补充新增列
function ensureColumn(table, col, typeDef) {
  const cols = all(`PRAGMA table_info(${table})`).map((r) => r.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${typeDef}`);
}
ensureColumn('analysis_results', 'competitors_mentioned', 'TEXT');
ensureColumn('analysis_results', 'comparison_signals', 'TEXT');

export const TABLES = [
  'connectors', 'assets', 'intents', 'expected_tasks', 'task_attempts', 'collection_records',
  'analysis_results', 'metric_snapshots', 'recovery_fixtures', 'audit_runs', 'repair_log', 'import_log', 'geo_recommendations',
];
export function resetAll() {
  for (const t of TABLES) db.exec(`DELETE FROM ${t}`);
  db.exec(`DELETE FROM sqlite_sequence`);
}

export function nowIso() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

// 数据导入：校验、清洗、幂等持久化
import fs from 'node:fs';
import path from 'node:path';
import { db, tx, run, get, resetAll, nowIso, ROOT } from './db.js';
import { validateResult } from './logic.js';

const empty = (v) => (v === '' || v === undefined ? null : v);
const bool = (v) => (v === true || v === 'True' || v === 'true' || v === 1 ? 1 : 0);
const jstr = (v) => JSON.stringify(v ?? []);

export function loadSeedFile(p) {
  const file = p || process.env.SEED_PATH || path.join(ROOT, 'data', 'seed_all.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * 导入 seed。默认 INSERT OR IGNORE（重复点击幂等且不覆盖已修复数据）；reset=true 先清库再导入。
 * 返回导入报告（每表新增/跳过/拒绝数 + 问题清单）。
 */
export function importSeed(data, { reset = false } = {}) {
  const report = { tables: {}, rejected: [], warnings: [], reset };
  const bump = (t, k) => { (report.tables[t] ||= { inserted: 0, skipped: 0, rejected: 0 })[k]++; };
  const ins = (t, sql, params) => {
    const r = run(`INSERT OR IGNORE INTO ${t} ${sql}`, ...params);
    bump(t, r.changes ? 'inserted' : 'skipped');
  };
  const reject = (t, id, reason) => { bump(t, 'rejected'); report.rejected.push({ table: t, id, reason }); };

  tx(() => {
    if (reset) resetAll();
    for (const r of data.connectors || [])
      ins('connectors', '(connector_id,platform,connector_type,collection_mode,endpoint,auth_mode,rate_limit_per_minute,enabled,note) VALUES (?,?,?,?,?,?,?,?,?)',
        [r.connector_id, r.platform, r.connector_type, r.collection_mode, r.endpoint, r.auth_mode, r.rate_limit_per_minute, bool(r.enabled), r.note]);
    for (const r of data.assets || [])
      ins('assets', '(asset_id,asset_type,asset_name,brand_id,brand_name,industry,official_domain,reference_claim,active,tenant_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [r.asset_id, r.asset_type, r.asset_name, r.brand_id, r.brand_name, r.industry, r.official_domain, r.reference_claim, bool(r.active), r.tenant_id]);
    const assetIds = new Set((data.assets || []).map((a) => a.asset_id));
    const intentIds = new Set();
    for (const r of data.intents || []) {
      if (!assetIds.has(r.asset_id)) { reject('intents', r.intent_id, `asset_id ${r.asset_id} 不存在`); continue; }
      intentIds.add(r.intent_id);
      ins('intents', '(intent_id,asset_id,intent_type,question,scenario,language) VALUES (?,?,?,?,?,?)',
        [r.intent_id, r.asset_id, r.intent_type, r.question, r.scenario, r.language]);
    }
    const taskKeys = new Set();
    for (const r of data.expected_tasks || []) {
      const key = `${r.asset_id}|${r.platform}|${r.business_date}`;
      if (r.task_key !== key) { reject('expected_tasks', r.task_key, `task_key 与 asset_id|platform|business_date 不一致，应为 ${key}`); continue; }
      if (!assetIds.has(r.asset_id)) { reject('expected_tasks', r.task_key, `asset_id ${r.asset_id} 不存在`); continue; }
      taskKeys.add(r.task_key);
      ins('expected_tasks', '(task_key,asset_id,brand_id,tenant_id,intent_id,platform,business_date,question,analysis_due_at,priority) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [r.task_key, r.asset_id, r.brand_id, r.tenant_id, empty(r.intent_id), r.platform, r.business_date, r.question, r.analysis_due_at, r.priority]);
    }
    const known = (t, id, key) => { if (taskKeys.has(key)) return true; reject(t, id, `task_key ${key} 不在应有任务集合中（孤儿记录）`); return false; };
    for (const r of data.task_attempts || []) {
      if (!known('task_attempts', r.attempt_id, r.task_key)) continue;
      ins('task_attempts', '(attempt_id,task_key,attempt_no,state,queued_at,started_at,finished_at,retry_count,error_code,worker_id,source_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [r.attempt_id, r.task_key, r.attempt_no, r.state, empty(r.queued_at), empty(r.queued_at), empty(r.finished_at), r.retry_count || 0, empty(r.error_code), empty(r.worker_id), empty(r.source_mode)]);
    }
    for (const r of data.collection_records || []) {
      if (!known('collection_records', r.capture_id, r.task_key)) continue;
      if (!empty(r.raw_answer)) { /* ok */ } else report.warnings.push(`${r.capture_id}: raw_answer 为空`);
      ins('collection_records', '(capture_id,task_key,asset_id,platform,business_date,intent_id,question,raw_answer,source_url,source_kind,captured_at,http_status,payload_valid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [r.capture_id, r.task_key, r.asset_id, r.platform, r.business_date, empty(r.intent_id), r.question, empty(r.raw_answer), empty(r.source_url), r.source_kind, r.captured_at, r.http_status, bool(r.payload_valid)]);
    }
    for (const r of data.analysis_results || []) {
      if (!known('analysis_results', r.result_id, r.task_key)) continue;
      const cap = get('SELECT * FROM collection_records WHERE capture_id=?', r.capture_id);
      const v = validateResult({ ...r, citation_urls: r.citation_urls }, cap);
      ins('analysis_results', '(result_id,task_key,capture_id,model_mode,model_name,brand_mentioned,recommended,sentiment,citation_urls,evidence_text,summary,risk_flags,analyzed_at,result_version,validation_status,validation_errors) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [r.result_id, r.task_key, empty(r.capture_id), r.model_mode, r.model_name, bool(r.brand_mentioned), bool(r.recommended), r.sentiment, jstr(r.citation_urls), empty(r.evidence_text),
          r.summary, jstr(r.risk_flags), r.analyzed_at, r.result_version || 1, v.status, JSON.stringify(v.errors)]);
    }
    for (const r of data.metric_snapshots || []) {
      const rate = r.reported_mention_rate === '' || r.reported_mention_rate == null ? null : Number(r.reported_mention_rate);
      ins('metric_snapshots', '(brand_id,platform,business_date,expected_tasks,reported_completed,reported_mention_rate,generated_at) VALUES (?,?,?,?,?,?,?)',
        [r.brand_id, r.platform, r.business_date, r.expected_tasks, r.reported_completed, Number.isNaN(rate) ? null : rate, r.generated_at]);
    }
    for (const r of data.recovery_fixtures || []) {
      if (!known('recovery_fixtures', r.task_key, r.task_key)) continue;
      ins('recovery_fixtures', '(task_key,recovery_mode,raw_answer,source_url,expected_mentioned,notes) VALUES (?,?,?,?,?,?)',
        [r.task_key, r.recovery_mode, r.raw_answer, r.source_url, bool(r.expected_mentioned), r.notes]);
    }
    run('INSERT INTO import_log(imported_at, report) VALUES (?,?)', nowIso(), JSON.stringify(report));
  });
  return report;
}

export function counts() {
  const o = {};
  for (const t of ['connectors', 'assets', 'intents', 'expected_tasks', 'task_attempts', 'collection_records', 'analysis_results', 'metric_snapshots', 'recovery_fixtures'])
    o[t] = get(`SELECT COUNT(*) c FROM ${t}`).c;
  return o;
}

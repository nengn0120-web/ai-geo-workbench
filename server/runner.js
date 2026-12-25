// 异步任务执行器：补采(recollect) / 重新解析(reanalyze)；以 task_attempts 状态机记录执行历史
import { tx, run, get, all, nowIso } from './db.js';
import { getState, publicState, validateResult, STALE_MINUTES } from './logic.js';
import { analyze, AnalyzeError } from './analyzer.js';

const STEP_DELAY = Number(process.env.STEP_DELAY_MS || 700);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const snap = (s) => s && ({
  status: s.status, valid: s.valid, flags: s.flags, attempts_count: s.attempts_count, latest_attempt: s.latest_attempt,
  collected: s.collected, analyzed: s.analyzed, result_version: s.result_version, result_mode: s.result_mode,
  mentioned: s.mentioned, recommended: s.recommended, validation: s.validation?.status ?? null,
});

export class Conflict extends Error {
  constructor(msg, attempt_id) { super(msg); this.attempt_id = attempt_id; this.status = 409; }
}

/** 同一 task_key 同时只允许一个本地任务在飞（幂等/防重复污染） */
function activeLocalJob(task_key) {
  const rows = all(`SELECT * FROM task_attempts WHERE task_key=? AND state IN ('queued','running') AND worker_id LIKE 'local-%'`, task_key);
  return rows.find((a) => (Date.now() - new Date(a.started_at || a.queued_at)) / 60000 < STALE_MINUTES) || null;
}

/**
 * 提交一个任务。同步部分在事务内完成（检查在飞任务 + 创建 attempt + 记录修复前状态），随后异步执行。
 * kind: 'recollect' | 'reanalyze' | 'dedupe'
 */
export function submit(task_key, kind, { mode, simulateFailure = false, trigger = 'manual' } = {}) {
  const before = getState(task_key);
  if (!before) { const e = new Error(`任务不存在: ${task_key}`); e.status = 404; throw e; }

  if (kind === 'dedupe') return dedupe(before, trigger);

  return tx(() => {
    const dup = activeLocalJob(task_key);
    if (dup) throw new Conflict(`任务已有进行中的执行 ${dup.attempt_id}（${dup.state}）`, dup.attempt_id);
    if (kind === 'recollect') {
      if (before.collected && before.valid) { const e = new Error('该任务已有效完成，无需补采'); e.status = 422; throw e; }
      if (!before.has_fixture) { const e = new Error('没有可用的离线补采夹具（需人工处理）'); e.status = 422; throw e; }
    }
    if (kind === 'reanalyze' && !before.collected) { const e = new Error('没有有效的原始采集记录，无法重新解析（请先补采）'); e.status = 422; throw e; }

    // 把卡住的旧 attempt 标记为 superseded，避免重复投递污染
    for (const a of before._raw.attempts) {
      if (!a.dedup_flag && (a.state === 'queued' || a.state === 'running'))
        run(`UPDATE task_attempts SET state='superseded', dedup_flag=1, error_message=?, finished_at=? WHERE attempt_id=?`, `被 ${kind} 取代（原状态 ${a.state}）`, nowIso(), a.attempt_id);
    }
    const no = (get('SELECT MAX(attempt_no) m FROM task_attempts WHERE task_key=?', task_key).m || 0) + 1;
    const attempt_id = `ATT-${task_key.replace(/\|/g, '-')}-${String(no).padStart(2, '0')}`;
    const t = nowIso();
    run(`INSERT INTO task_attempts(attempt_id,task_key,attempt_no,state,queued_at,retry_count,worker_id,source_mode) VALUES (?,?,?,?,?,?,?,?)`,
      attempt_id, task_key, no, 'queued', t, no - 1, 'local-runner', kind === 'recollect' ? 'simulated_recovery' : 'reanalyze');
    const log = run(`INSERT INTO repair_log(task_key,action,attempt_id,status,before_state,detail,created_at) VALUES (?,?,?,?,?,?,?)`,
      task_key, kind, attempt_id, 'queued', JSON.stringify(snap(before)), trigger, t);
    setTimeout(() => execute({ task_key, kind, attempt_id, logId: Number(log.lastInsertRowid), mode, simulateFailure }).catch((e) => console.error('job crashed', e)), 20);
    return { attempt_id, repair_id: Number(log.lastInsertRowid), kind, state: 'queued', before: snap(before) };
  });
}

function dedupe(before, trigger) {
  return tx(() => {
    const live = before._raw.attempts.filter((a) => !a.dedup_flag && a.source_mode !== 'reanalyze' && ['completed', 'queued', 'running'].includes(a.state));
    if (live.length < 2) return { kind: 'dedupe', noop: true, message: '没有重复投递' };
    const keep = live.filter((a) => a.state === 'completed').sort((a, b) => a.attempt_no - b.attempt_no)[0] || live[live.length - 1];
    const marked = [];
    for (const a of live) if (a.attempt_id !== keep.attempt_id) {
      run(`UPDATE task_attempts SET dedup_flag=1, error_message=? WHERE attempt_id=?`, `重复投递，已折叠（保留 ${keep.attempt_id}）`, a.attempt_id);
      marked.push(a.attempt_id);
    }
    const after = getState(before.task_key);
    const log = run(`INSERT INTO repair_log(task_key,action,status,before_state,after_state,detail,created_at,finished_at) VALUES (?,?,?,?,?,?,?,?)`,
      before.task_key, 'dedupe', 'done', JSON.stringify(snap(before)), JSON.stringify(snap(after)), `保留 ${keep.attempt_id}，折叠 ${marked.join(',')}`, nowIso(), nowIso());
    return { kind: 'dedupe', repair_id: Number(log.lastInsertRowid), kept: keep.attempt_id, folded: marked, before: snap(before), after: snap(after) };
  });
}

const setAttempt = (id, fields) => {
  const keys = Object.keys(fields);
  run(`UPDATE task_attempts SET ${keys.map((k) => `${k}=?`).join(',')} WHERE attempt_id=?`, ...keys.map((k) => fields[k]), id);
};

async function execute({ task_key, kind, attempt_id, logId, mode, simulateFailure }) {
  const finish = (state, extra = {}, detail) => {
    setAttempt(attempt_id, { state, finished_at: nowIso(), ...extra });
    const after = getState(task_key);
    run(`UPDATE repair_log SET status=?, after_state=?, detail=COALESCE(detail,'') || ?, finished_at=? WHERE id=?`,
      state === 'completed' ? 'done' : 'failed', JSON.stringify(snap(after)), detail ? ` | ${detail}` : '', nowIso(), logId);
  };
  try {
    setAttempt(attempt_id, { state: 'running', started_at: nowIso() });
    run(`UPDATE repair_log SET status='running' WHERE id=?`, logId);
    await sleep(STEP_DELAY);

    let cap;
    const st = getState(task_key);
    if (kind === 'recollect') {
      const fx = get('SELECT * FROM recovery_fixtures WHERE task_key=?', task_key);
      if (!fx || !fx.raw_answer) return finish('collection_failed', { error_code: 'NO_FIXTURE', error_message: '补采夹具缺失' }, 'NO_FIXTURE');
      const t = st._raw;
      const capture_id = `CAP-REC-${attempt_id}`;
      run(`INSERT OR IGNORE INTO collection_records(capture_id,task_key,asset_id,platform,business_date,intent_id,question,raw_answer,source_url,source_kind,captured_at,http_status,payload_valid,attempt_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        capture_id, task_key, st.asset_id, st.platform, st.business_date, null, st.question, fx.raw_answer, fx.source_url, 'simulated_recollection', nowIso(), 200, 1, attempt_id);
      cap = get('SELECT * FROM collection_records WHERE capture_id=?', capture_id);
      await sleep(STEP_DELAY);
    } else {
      cap = st._raw.cap;
      if (!cap) return finish('collection_failed', { error_code: 'NO_CAPTURE', error_message: '无原始回答' }, 'NO_CAPTURE');
    }

    const asset = get('SELECT * FROM assets WHERE asset_id=?', st.asset_id);
    const allAssets = all('SELECT asset_id, asset_name, brand_id, brand_name FROM assets');
    const versionRow = () => (get('SELECT MAX(result_version) m FROM analysis_results WHERE task_key=?', task_key).m || 0) + 1;
    const writeResult = (fields) => {
      const v = versionRow();
      run(`INSERT INTO analysis_results(result_id,task_key,capture_id,model_mode,model_name,brand_mentioned,recommended,sentiment,citation_urls,evidence_text,summary,risk_flags,analyzed_at,result_version,validation_status,validation_errors,error_message,attempt_id,competitors_mentioned,comparison_signals)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        `ANA-${attempt_id}`, task_key, cap.capture_id, fields.model_mode, fields.model_name, fields.brand_mentioned ?? null, fields.recommended ?? null,
        fields.sentiment ?? null, JSON.stringify(fields.citation_urls ?? []), fields.evidence_text ?? null, fields.summary ?? null,
        JSON.stringify(fields.risk_flags ?? []), nowIso(), v, fields.validation_status, JSON.stringify(fields.validation_errors ?? []), fields.error_message ?? null, attempt_id,
        JSON.stringify(fields.competitors_mentioned ?? []), JSON.stringify(fields.comparison_signals ?? []));
      return v;
    };

    let out;
    try {
      out = await analyze({ raw: cap.raw_answer, asset, question: st.question, sourceUrl: cap.source_url, allAssets }, { mode, simulateFailure });
    } catch (e) {
      const code = e instanceof AnalyzeError ? e.code : 'ANALYZE_ERROR';
      const mm = (mode || process.env.LLM_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
      tx(() => writeResult({ model_mode: mm, model_name: mm === 'live' ? (process.env.LLM_MODEL || 'live') : 'rule-based-mock-v1', validation_status: 'failed', error_message: `${code}: ${e.message}` }));
      return finish('analysis_failed', { error_code: code, error_message: String(e.message).slice(0, 300) }, `${code}`);
    }
    const o = out.output;
    const v = validateResult(o, cap);
    tx(() => writeResult({ ...o, model_mode: out.model_mode, model_name: out.model_name, validation_status: v.status, validation_errors: v.errors }));
    if (v.status === 'invalid')
      return finish('analysis_failed', { error_code: 'VALIDATION_FAILED', error_message: v.errors.map((e) => e.code).join(',') }, `证据/引用校验失败: ${v.errors.map((e) => e.code).join(',')}`);
    finish('completed', { error_code: null, error_message: null });
  } catch (e) {
    console.error(e);
    try { finish('analysis_failed', { error_code: 'RUNNER_ERROR', error_message: String(e.message).slice(0, 300) }); } catch {}
  }
}

export const jobStatus = (attempt_id) => get('SELECT * FROM task_attempts WHERE attempt_id=?', attempt_id);
export { publicState };

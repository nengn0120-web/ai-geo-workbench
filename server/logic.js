// 业务口径：状态推导、结果校验、巡检、统计
import { all, get, nowIso } from './db.js';

export const STALE_MINUTES = Number(process.env.STALE_MINUTES || 30);
export const ANOMALY_TYPES = {
  missing_task: '缺失（无任何执行记录）',
  collection_failed: '采集失败',
  analysis_failed: '分析失败',
  running_stale: '运行中卡住',
  queued_stale: '排队超时',
  completed_without_result: '已完成但无分析结果',
  invalid_evidence: '证据无法在原文中追溯',
  unsupported_citation: '引用链接与采集来源不符',
  duplicate_attempt: '重复执行',
  aggregate_inconsistency: '报表快照与明细不一致',
};

const J = (s, d) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
const groupBy = (rows, k) => rows.reduce((m, r) => ((m[r[k]] ||= []).push(r), m), {});

/** 校验一个结构化结果是否可信：schema + 证据可追溯 + 引用匹配 */
export function validateResult(res, cap) {
  const errors = [];
  const urls = Array.isArray(res.citation_urls) ? res.citation_urls : null;
  if (typeof res.summary !== 'string' || !res.summary) errors.push({ code: 'SCHEMA', msg: 'summary 缺失' });
  if (typeof res.brand_mentioned !== 'boolean') errors.push({ code: 'SCHEMA', msg: 'brand_mentioned 非布尔' });
  if (typeof res.recommended !== 'boolean') errors.push({ code: 'SCHEMA', msg: 'recommended 非布尔' });
  if (!urls) errors.push({ code: 'SCHEMA', msg: 'citation_urls 非数组' });
  if (!Array.isArray(res.risk_flags)) errors.push({ code: 'SCHEMA', msg: 'risk_flags 非数组' });
  if (!cap) {
    errors.push({ code: 'CAPTURE_MISSING', msg: '关联的原始采集记录不存在' });
  } else {
    const ev = res.evidence_text;
    if (typeof ev !== 'string' || !ev.trim()) errors.push({ code: 'EVIDENCE_EMPTY', msg: 'evidence_text 为空' });
    else if (!(cap.raw_answer || '').includes(ev)) errors.push({ code: 'EVIDENCE_NOT_IN_RAW', msg: 'evidence_text 不是 raw_answer 的子串' });
    for (const u of urls || []) {
      if (u !== cap.source_url) errors.push({ code: 'CITATION_NOT_IN_SOURCE', msg: `引用 ${u} 与采集来源 ${cap.source_url} 不一致` });
    }
    if (Array.isArray(res.competitors_mentioned)) {
      for (const comp of res.competitors_mentioned) {
        if (typeof comp !== 'string' || !comp.trim() || !(cap.raw_answer || '').includes(comp)) {
          errors.push({ code: 'COMPETITOR_NOT_IN_RAW', msg: `竞品「${comp}」未出现在原始回答中` });
        }
      }
    }
  }
  return { status: errors.length ? 'invalid' : 'valid', errors };
}

export function hydrateResult(r) {
  if (!r) return null;
  return {
    ...r,
    brand_mentioned: r.brand_mentioned == null ? null : !!r.brand_mentioned,
    recommended: r.recommended == null ? null : !!r.recommended,
    citation_urls: J(r.citation_urls, []),
    risk_flags: J(r.risk_flags, []),
    competitors_mentioned: J(r.competitors_mentioned, []),
    comparison_signals: J(r.comparison_signals, []),
    validation_errors: J(r.validation_errors, []),
  };
}

const minutesBetween = (a, b) => (new Date(b) - new Date(a)) / 60000;

/** 活动结果：优先最新的 valid 版本，其次最新的非 failed 版本；failed 仅留在历史中 */
function pickActive(results) {
  const ok = results.filter((r) => r.validation_status !== 'failed').sort((a, b) => b.result_version - a.result_version);
  return ok.find((r) => r.validation_status === 'valid') || ok[0] || null;
}

function loadIndexes() {
  return {
    tasks: all(`SELECT t.*, a.asset_name, a.asset_type, a.brand_name, a.official_domain, a.industry, a.reference_claim, i.intent_type
                FROM expected_tasks t
                LEFT JOIN assets a ON a.asset_id=t.asset_id
                LEFT JOIN intents i ON i.intent_id=t.intent_id
                ORDER BY t.business_date, t.platform, t.asset_id`),
    attempts: groupBy(all(`SELECT * FROM task_attempts ORDER BY attempt_no`), 'task_key'),
    caps: groupBy(all(`SELECT * FROM collection_records ORDER BY captured_at`), 'task_key'),
    results: groupBy(all(`SELECT * FROM analysis_results ORDER BY result_version`), 'task_key'),
    fixtures: new Set(all(`SELECT task_key FROM recovery_fixtures`).map((r) => r.task_key)),
    advice: groupBy(all(`SELECT * FROM geo_recommendations ORDER BY id DESC`), 'task_key'),
    assets: all(`SELECT * FROM assets`),
  };
}

function stateOf(task, ix, asOfD) {
  const attempts = ix.attempts[task.task_key] || [];
  const caps = ix.caps[task.task_key] || [];
  const results = (ix.results[task.task_key] || []).map(hydrateResult);
  const live = attempts.filter((a) => !a.dedup_flag);
  const validCaps = caps.filter((c) => c.http_status === 200 && c.payload_valid && (c.raw_answer || '').trim());
  const active = pickActive(results);
  const capOfResult = active ? caps.find((c) => c.capture_id === active.capture_id) : null;
  const cap = capOfResult || validCaps[validCaps.length - 1] || caps[caps.length - 1] || null;
  const validation = active ? validateResult(active, capOfResult && validCaps.includes(capOfResult) ? capOfResult : null) : null;
  const valid = !!(active && validation.status === 'valid');

  const latest = [...live].sort((a, b) => a.attempt_no - b.attempt_no).pop() || null;
  const completedAny = live.some((a) => a.state === 'completed');
  const inflight = live.filter((a) => a.state === 'queued' || a.state === 'running');
  const isStale = (a) => minutesBetween(a.started_at || a.queued_at, asOfD) > STALE_MINUTES;
  const freshInflight = inflight.filter((a) => !isStale(a));
  const staleInflight = inflight.filter(isStale);
  // 重复投递只统计采集/执行类 attempt；人工“重新解析”(reanalyze) 不算重复投递
  const dupSet = live.filter((a) => a.source_mode !== 'reanalyze' && ['completed', 'queued', 'running'].includes(a.state));
  const dupCount = dupSet.length;

  const flags = [];
  const details = {};
  const add = (t, d) => { flags.push(t); details[t] = d; };

  if (!attempts.length && !valid) add('missing_task', '没有任何执行尝试记录');
  if (!valid) {
    if (!completedAny && latest) {
      if (latest.state === 'collection_failed') add('collection_failed', `${latest.error_code || ''} ${latest.error_message || ''}`.trim());
      else if (latest.state === 'analysis_failed') add('analysis_failed', `${latest.error_code || ''} ${latest.error_message || ''}`.trim());
    }
    if (!completedAny || !active) {
      const stRun = staleInflight.find((a) => a.state === 'running');
      const stQ = staleInflight.find((a) => a.state === 'queued');
      if (stRun && !freshInflight.length) add('running_stale', `${stRun.attempt_id} 自 ${stRun.queued_at} 起仍为 running (${stRun.error_code || ''})`);
      else if (stQ && !freshInflight.length) add('queued_stale', `${stQ.attempt_id} 自 ${stQ.queued_at} 起仍为 queued (${stQ.error_code || ''})`);
    }
    if (completedAny && !active) add('completed_without_result', '执行状态为 completed，但没有任何分析结果');
    if (active && validation.status === 'invalid') {
      const codes = validation.errors.map((e) => e.code);
      if (codes.some((c) => ['EVIDENCE_EMPTY', 'EVIDENCE_NOT_IN_RAW', 'CAPTURE_MISSING', 'SCHEMA'].includes(c)))
        add('invalid_evidence', validation.errors.filter((e) => e.code !== 'CITATION_NOT_IN_SOURCE').map((e) => e.msg).join('；'));
      if (codes.includes('CITATION_NOT_IN_SOURCE'))
        add('unsupported_citation', validation.errors.filter((e) => e.code === 'CITATION_NOT_IN_SOURCE').map((e) => e.msg).join('；'));
    }
  }
  if (dupCount > 1) add('duplicate_attempt', `存在 ${dupCount} 条有效投递（${dupSet.map((a) => a.attempt_id).join(', ')}）`);

  const inProgress = !valid && freshInflight.length > 0;
  const hasFixture = ix.fixtures.has(task.task_key);
  const hasValidCapture = validCaps.length > 0;
  let plan;
  if (valid) plan = flags.includes('duplicate_attempt') ? 'dedupe' : 'none';
  else if (inProgress) plan = 'wait';
  else if (hasValidCapture) plan = 'reanalyze';
  else plan = hasFixture ? 'recollect' : 'manual';

  const lastErr = [...attempts].reverse().find((a) => a.error_code && a.error_code !== '');
  return {
    task_key: task.task_key,
    asset_id: task.asset_id, asset_name: task.asset_name, asset_type: task.asset_type,
    brand_id: task.brand_id, brand_name: task.brand_name, official_domain: task.official_domain,
    intent_type: task.intent_type || 'Unknown',
    platform: task.platform, business_date: task.business_date, question: task.question,
    due_at: task.analysis_due_at, overdue: !valid && asOfD > new Date(task.analysis_due_at),
    executed: attempts.length > 0, collected: validCaps.length > 0, analyzed: !!active,
    valid, status: valid ? 'valid' : inProgress ? 'in_progress' : 'anomaly',
    flags, flag_details: details, recovery_plan: plan, has_fixture: hasFixture,
    attempts_count: attempts.length,
    latest_attempt: latest ? { attempt_id: latest.attempt_id, state: latest.state, error_code: latest.error_code, attempt_no: latest.attempt_no } : null,
    last_error: lastErr ? `${lastErr.error_code}${lastErr.error_message ? ': ' + lastErr.error_message : ''}` : null,
    mentioned: valid ? !!active.brand_mentioned : null,
    recommended: valid ? !!active.recommended : null,
    sentiment: valid ? (active.sentiment || (active.brand_mentioned ? 'neutral' : 'not_mentioned')) : null,
    risk_flags: valid ? (active.risk_flags || []) : [],
    citation_urls: valid ? (active.citation_urls || []) : [],
    competitors_mentioned: valid ? (active.competitors_mentioned || []) : [],
    comparison_signals: valid ? (active.comparison_signals || []) : [],
    has_geo_advice: (ix.advice[task.task_key] || []).length > 0,
    result_version: active?.result_version ?? null, result_mode: active?.model_mode ?? null,
    validation: validation ? { status: validation.status, errors: validation.errors } : null,
    _raw: { attempts, caps, results, cap, active, advice: ix.advice[task.task_key] || [] },
  };
}

export function buildStates({ asOf } = {}) {
  const ix = loadIndexes();
  const asOfD = asOf ? new Date(asOf) : new Date();
  return ix.tasks.map((t) => stateOf(t, ix, asOfD));
}
export function getState(task_key, opts = {}) {
  return buildStates(opts).find((s) => s.task_key === task_key) || null;
}
export const publicState = ({ _raw, ...s }) => s;

export function filterStates(states, q = {}) {
  return states.filter((s) =>
    (!q.brand_id || s.brand_id === q.brand_id) && (!q.asset_id || s.asset_id === q.asset_id) &&
    (!q.platform || s.platform === q.platform) && (!q.business_date || s.business_date === q.business_date) &&
    (!q.status || s.status === q.status) && (!q.flag || s.flags.includes(q.flag)) &&
    (!q.q || (s.question + s.asset_name + s.task_key).toLowerCase().includes(String(q.q).toLowerCase())));
}

const rate = (n, d) => (d ? Math.round((n / d) * 10000) / 10000 : null);
function agg(states) {
  const expected = states.length;
  const valid = states.filter((s) => s.valid);
  const mentioned = valid.filter((s) => s.mentioned).length;
  const recommended = valid.filter((s) => s.recommended).length;
  return {
    expected, executed: states.filter((s) => s.executed).length, collected: states.filter((s) => s.collected).length,
    analyzed: states.filter((s) => s.analyzed).length, valid: valid.length,
    anomaly: states.filter((s) => s.flags.length).length, in_progress: states.filter((s) => s.status === 'in_progress').length,
    completion_rate: rate(valid.length, expected), mention_rate: rate(mentioned, valid.length), recommend_rate: rate(recommended, valid.length),
  };
}

export function overview(q = {}) {
  const states = filterStates(buildStates(), q);
  const grp = (key) => Object.entries(groupBy(states, key)).map(([k, v]) => ({ key: k, ...agg(v) })).sort((a, b) => a.key.localeCompare(b.key));
  const flagCounts = {};
  for (const s of states) for (const f of s.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
  return {
    totals: agg(states),
    by_platform: grp('platform'), by_brand: grp('brand_id').map((r) => ({ ...r, name: states.find((s) => s.brand_id === r.key)?.brand_name })),
    by_date: grp('business_date'), flag_counts: flagCounts,
  };
}

/** 报表快照 vs 明细重算 */
export function snapshotDiffs(states = buildStates()) {
  const snaps = all(`SELECT * FROM metric_snapshots ORDER BY business_date, brand_id, platform`);
  return snaps.map((m) => {
    const grp = states.filter((s) => s.brand_id === m.brand_id && s.platform === m.platform && s.business_date === m.business_date);
    const a = agg(grp);
    const reasons = [];
    if (a.expected !== m.expected_tasks) reasons.push(`应有任务数 ${m.expected_tasks} ≠ 明细 ${a.expected}`);
    if (a.valid !== m.reported_completed) reasons.push(`有效完成 ${m.reported_completed} ≠ 明细 ${a.valid}`);
    const rm = m.reported_mention_rate;
    if ((rm == null) !== (a.mention_rate == null) || (rm != null && Math.abs(rm - a.mention_rate) > 0.0005))
      reasons.push(`提及率 ${rm ?? '空'} ≠ 明细 ${a.mention_rate ?? '空'}`);
    return { brand_id: m.brand_id, platform: m.platform, business_date: m.business_date,
      reported: { expected: m.expected_tasks, completed: m.reported_completed, mention_rate: rm },
      computed: { expected: a.expected, completed: a.valid, mention_rate: a.mention_rate },
      consistent: reasons.length === 0, reasons };
  });
}

export function runAudit({ asOf } = {}) {
  const asOfStr = asOf || nowIso();
  const states = buildStates({ asOf: asOfStr });
  const anomalies = [];
  for (const s of states) {
    for (const f of s.flags) {
      anomalies.push({ type: f, label: ANOMALY_TYPES[f], task_key: s.task_key, brand_id: s.brand_id, platform: s.platform, business_date: s.business_date,
        asset_name: s.asset_name, detail: s.flag_details[f], overdue: s.overdue, resolved_by: s.valid, recovery_plan: s.recovery_plan, status: s.status });
    }
  }
  // 历史版本中存在、但已被更新的有效版本取代的坏结果：仍然上报（可追溯性审计），标记 superseded
  for (const s of states) {
    const act = s._raw.active;
    for (const r of s._raw.results) {
      if (!act || r.result_id === act.result_id || r.validation_status !== 'invalid') continue;
      const cap = s._raw.caps.find((c) => c.capture_id === r.capture_id);
      const v = validateResult(r, cap);
      const kinds = new Set(v.errors.map((e) => (e.code === 'CITATION_NOT_IN_SOURCE' ? 'unsupported_citation' : 'invalid_evidence')));
      for (const t of kinds) {
        anomalies.push({ type: t, label: ANOMALY_TYPES[t], task_key: s.task_key, brand_id: s.brand_id, platform: s.platform, business_date: s.business_date,
          asset_name: s.asset_name, superseded: true, resolved_by: true, recovery_plan: 'none', status: 'superseded',
          detail: `历史版本 v${r.result_version}（${r.result_id}）: ${v.errors.map((e) => e.msg).join('；')}；已被 v${act.result_version} 取代` });
      }
    }
  }
  const diffs = snapshotDiffs(states).filter((d) => !d.consistent);
  for (const d of diffs) {
    anomalies.push({ type: 'aggregate_inconsistency', label: ANOMALY_TYPES.aggregate_inconsistency, task_key: null,
      brand_id: d.brand_id, platform: d.platform, business_date: d.business_date, detail: d.reasons.join('；'),
      reported: d.reported, computed: d.computed, recovery_plan: 'rebuild_snapshot', status: 'anomaly' });
  }
  const byType = {};
  for (const a of anomalies) byType[a.type] = (byType[a.type] || 0) + 1;
  const t = agg(states);
  const summary = { as_of: asOfStr, expected: t.expected, valid: t.valid, not_valid: t.expected - t.valid,
    overdue_not_valid: states.filter((s) => s.overdue).length, superseded_findings: anomalies.filter((a) => a.superseded).length, anomalous_tasks: t.anomaly, by_type: byType, snapshot_inconsistent: diffs.length };
  return { summary, anomalies };
}

export function hydrateAdvice(r) {
  if (!r) return null;
  return {
    ...r,
    content_actions: J(r.content_actions, []),
    target_keywords: J(r.target_keywords, []),
    authority_sources: J(r.authority_sources, []),
  };
}

function hostOf(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
}

/** GEO 洞察面板数据：可见度/SOV、情感分布、平台×日期趋势、引用域名、意图表现、竞品对比、缺口任务 */
export function geoInsights(q = {}) {
  const allStates = buildStates();
  const states = filterStates(allStates, q);
  const valid = states.filter((s) => s.valid);
  const mentioned = valid.filter((s) => s.mentioned);
  const recommended = valid.filter((s) => s.recommended);

  // 官方域名映射
  const officialMap = {};
  for (const a of all(`SELECT DISTINCT brand_id, brand_name, official_domain FROM assets WHERE official_domain IS NOT NULL`)) {
    const h = hostOf(a.official_domain);
    if (h) officialMap[h] = { brand_id: a.brand_id, brand_name: a.brand_name };
  }

  // 1. 情感分布
  const sentCounts = { positive: 0, neutral: 0, negative: 0, not_mentioned: 0 };
  for (const s of valid) {
    const k = s.sentiment in sentCounts ? s.sentiment : 'neutral';
    sentCounts[k]++;
  }
  const sentiment = Object.entries(sentCounts).map(([key, count]) => ({ key, count, rate: rate(count, valid.length) }));

  // 2. 引用来源域名统计
  const domMap = {};
  let totalCitations = 0, officialCitations = 0;
  for (const s of valid) {
    for (const u of s.citation_urls || []) {
      const h = hostOf(u);
      if (!h) continue;
      totalCitations++;
      const off = officialMap[h];
      if (off) officialCitations++;
      if (!domMap[h]) domMap[h] = { domain: h, count: 0, is_official: !!off, brand_name: off?.brand_name || null };
      domMap[h].count++;
    }
  }
  const citation_domains = Object.values(domMap)
    .map((d) => ({ ...d, share: rate(d.count, totalCitations) }))
    .sort((a, b) => b.count - a.count);

  // 3. 平台 × 日期趋势
  const dates = [...new Set(states.map((s) => s.business_date))].sort();
  const platforms = [...new Set(states.map((s) => s.platform))].sort();
  const trends = dates.map((date) => {
    const byPlat = {};
    for (const p of platforms) {
      const grp = states.filter((s) => s.business_date === date && s.platform === p);
      const a = agg(grp);
      byPlat[p] = { expected: a.expected, valid: a.valid, completion_rate: a.completion_rate, mention_rate: a.mention_rate, recommend_rate: a.recommend_rate };
    }
    return { date, platforms: byPlat };
  });

  // 4. 意图类型表现
  const by_intent_type = Object.entries(groupBy(states, 'intent_type')).map(([intent_type, grp]) => {
    const a = agg(grp);
    const v = grp.filter((s) => s.valid);
    const pos = v.filter((s) => s.sentiment === 'positive').length;
    return { intent_type, ...a, positive_rate: rate(pos, v.length), recommend_conversion: rate(v.filter((s) => s.recommended).length, v.filter((s) => s.mentioned).length) };
  }).sort((a, b) => a.intent_type.localeCompare(b.intent_type));

  // 5. 品牌声量份额（SOV）与平台矩阵（在当前平台/日期筛选下横向对比各品牌）
  const benchStates = filterStates(allStates, { platform: q.platform, business_date: q.business_date });
  const totalBenchMentions = benchStates.filter((s) => s.valid && s.mentioned).length;
  const brand_sov = Object.entries(groupBy(benchStates, 'brand_id')).map(([brand_id, grp]) => {
    const a = agg(grp);
    const v = grp.filter((s) => s.valid);
    const m = v.filter((s) => s.mentioned).length;
    const r = v.filter((s) => s.recommended).length;
    const pos = v.filter((s) => s.sentiment === 'positive').length;
    const bCits = v.flatMap((s) => s.citation_urls || []);
    const bOff = bCits.filter((u) => officialMap[hostOf(u)]?.brand_id === brand_id).length;
    const platMatrix = {};
    for (const p of platforms) {
      const pa = agg(grp.filter((s) => s.platform === p));
      platMatrix[p] = { mention_rate: pa.mention_rate, recommend_rate: pa.recommend_rate, valid: pa.valid, expected: pa.expected };
    }
    return {
      brand_id, brand_name: grp[0]?.brand_name || brand_id,
      expected: a.expected, valid: a.valid, mentions: m,
      sov: rate(m, totalBenchMentions),
      mention_rate: a.mention_rate, recommend_rate: a.recommend_rate,
      recommend_conversion: rate(r, m), positive_rate: rate(pos, v.length),
      official_citation_rate: rate(bOff, bCits.length),
      platforms: platMatrix,
    };
  }).sort((a, b) => (b.mention_rate || 0) - (a.mention_rate || 0));

  // 6. 竞品同框与对比信号统计
  const compMap = {};
  const sigMap = {};
  for (const s of valid) {
    for (const c of s.competitors_mentioned || []) compMap[c] = (compMap[c] || 0) + 1;
    const raw = s._raw.cap?.raw_answer || '';
    const sigs = (s.comparison_signals && s.comparison_signals.length) ? s.comparison_signals : [
      ...(/两至三家供应商|多家供应商/.test(raw) ? ['建议多供应商对比'] : []),
      ...(/同类产品/.test(raw) ? ['提及同类产品对比'] : []),
      ...(/避免依赖单一商品/.test(raw) ? ['提示避免单一商品推荐'] : []),
      ...(/未点名具体候选/.test(raw) ? ['未点名具体品牌'] : []),
    ];
    for (const sig of sigs) sigMap[sig] = (sigMap[sig] || 0) + 1;
  }
  const co_mentioned_competitors = Object.entries(compMap).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
  const comparison_signals = Object.entries(sigMap).map(([signal, count]) => ({ signal, count, rate: rate(count, valid.length) })).sort((a, b) => b.count - a.count);

  // 7. 待优化 GEO 缺口任务（未提及 > 已提及未推荐 > 有风险标记）
  const gap_tasks = valid
    .filter((s) => !s.mentioned || !s.recommended || (s.risk_flags || []).length > 0)
    .map((s) => ({
      task_key: s.task_key, asset_name: s.asset_name, brand_name: s.brand_name,
      platform: s.platform, business_date: s.business_date, intent_type: s.intent_type, question: s.question,
      mentioned: s.mentioned, recommended: s.recommended, sentiment: s.sentiment, risk_flags: s.risk_flags,
      priority: !s.mentioned ? 'high' : 'medium',
      gap_type: !s.mentioned ? '未提及' : !s.recommended ? '提及未推荐' : '存在风险提示',
      latest_advice: hydrateAdvice(s._raw.advice[0] || null),
    }))
    .sort((a, b) => (a.priority === 'high' ? 0 : 1) - (b.priority === 'high' ? 0 : 1) || a.business_date.localeCompare(b.business_date));

  return {
    kpis: {
      expected: states.length, valid: valid.length,
      visibility_rate: rate(mentioned.length, valid.length),
      recommend_rate: rate(recommended.length, valid.length),
      recommend_conversion: rate(recommended.length, mentioned.length),
      positive_rate: rate(sentCounts.positive, valid.length),
      official_citation_rate: rate(officialCitations, totalCitations),
      total_citations: totalCitations,
      gap_tasks_count: gap_tasks.length,
      advice_generated_count: gap_tasks.filter((g) => g.latest_advice).length,
    },
    platforms, dates, sentiment, citation_domains, trends, by_intent_type, brand_sov,
    competitive: { co_mentioned_competitors, comparison_signals },
    gap_tasks: gap_tasks.slice(0, 40),
  };
}

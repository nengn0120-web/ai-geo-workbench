// 端到端冒烟测试：node scripts/smoke.mjs   （使用临时数据库，Mock 模式）
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-'));
process.env.DB_PATH = path.join(tmp, 't.db');
process.env.STEP_DELAY_MS = '40';
process.env.LLM_MODE = 'mock';
const { createServer } = await import('../server/index.js');

const srv = createServer().listen(0);
const base = `http://localhost:${srv.address().port}`;
const call = async (m, p, b) => {
  const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json() };
};
let fail = 0;
const ok = (c, msg, extra = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${msg} ${extra}`); if (!c) fail++; };
const wait = async (key, pred, ms = 8000) => {
  const t = Date.now();
  while (Date.now() - t < ms) { const d = (await call('GET', `/api/v1/tasks/${encodeURIComponent(key)}`)).body; if (pred(d)) return d; await new Promise((r) => setTimeout(r, 60)); }
  throw new Error('timeout ' + key);
};

let r = await call('POST', '/api/v1/seed/import');
ok(r.body.tables.expected_tasks.inserted === 144, 'import 144 expected tasks', JSON.stringify(r.body.rejected));
r = await call('POST', '/api/v1/seed/import');
ok(r.body.tables.expected_tasks.inserted === 0 && r.body.tables.task_attempts.inserted === 0, '重复导入幂等（无新增）');

r = await call('GET', '/api/v1/dashboard/overview');
const t0 = r.body.totals;
console.log('overview', JSON.stringify(t0));
ok(t0.expected === 144, '应有任务 144');
ok(t0.valid < t0.executed || t0.valid < 144, '有效完成数 ≠ 执行记录数', `valid=${t0.valid} executed=${t0.executed}`);

r = await call('POST', '/api/v1/audit/run');
const bt = r.body.summary.by_type;
console.log('audit by_type', JSON.stringify(bt), 'snapshot_inconsistent', r.body.summary.snapshot_inconsistent);
for (const k of ['missing_task', 'collection_failed', 'analysis_failed', 'running_stale', 'queued_stale', 'completed_without_result', 'invalid_evidence', 'unsupported_citation', 'duplicate_attempt', 'aggregate_inconsistency'])
  ok(bt[k] > 0, `巡检识别 ${k}`, bt[k]);

// Mock 解析准确度：用补采夹具中的 expected_mentioned 对照
const { analyze } = await import('../server/analyzer.js');
const seed = JSON.parse(fs.readFileSync(new URL('../data/seed_all.json', import.meta.url)));
const assets = Object.fromEntries(seed.assets.map((a) => [a.asset_id, a]));
let good = 0;
for (const f of seed.recovery_fixtures) {
  const { output } = await analyze({ raw: f.raw_answer, asset: assets[f.task_key.split('|')[0]], sourceUrl: f.source_url });
  if (output.brand_mentioned === f.expected_mentioned && f.raw_answer.includes(output.evidence_text)) good++;
}
ok(good === seed.recovery_fixtures.length, `Mock 提及判断与夹具一致 ${good}/${seed.recovery_fixtures.length}`);

// 补采：缺失任务
const miss = r.body.anomalies.find((a) => a.type === 'missing_task');
const key = miss.task_key;
r = await call('POST', `/api/v1/tasks/${encodeURIComponent(key)}/recover`, {});
ok(r.status === 200 && r.body.attempt_id, `补采 ${key}`, JSON.stringify(r.body.plan));
const dup = await call('POST', `/api/v1/tasks/${encodeURIComponent(key)}/recover`, {});
ok(dup.status === 409, '重复点击返回 409（不产生重复结果）', dup.status);
let d = await wait(key, (x) => x.task.valid);
ok(d.task.valid && d.attempts.length === 1 && d.results.length === 1, '补采后有效完成，且只有 1 条 attempt / 1 条结果');
ok(d.repairs[0].before_state.valid === false && d.repairs[0].after_state.valid === true, '保存了修复前后状态');

// 重新解析 + 失败状态保留
const k2 = r.body ? key : key;
r = await call('POST', `/api/v1/tasks/${encodeURIComponent(k2)}/reanalyze`, { simulate_failure: true });
await wait(k2, (x) => x.attempts[0].state === 'analysis_failed');
d = (await call('GET', `/api/v1/tasks/${encodeURIComponent(k2)}`)).body;
ok(d.results[0].validation_status === 'failed' && d.task.valid, '解析失败保留 failed 记录且不破坏原有效结果');
await call('POST', `/api/v1/tasks/${encodeURIComponent(k2)}/reanalyze`, {});
d = await wait(k2, (x) => x.attempts[0].state === 'completed' && x.attempts[0].attempt_no === 3);
ok(d.active_result.result_version === 3 && d.active_result.validation_status === 'valid', '重新解析生成新版本', `v${d.active_result.result_version} ${d.active_result.model_mode}`);

// GEO 洞察面板、竞品校验与 GEO 优化建议生成
r = await call('GET', '/api/v1/geo/insights');
ok(r.status === 200 && r.body.trends.length === 4 && r.body.citation_domains.length >= 4, 'GEO 洞察接口返回趋势与引用域名', `domains=${r.body.citation_domains.length} sov=${r.body.brand_sov.length}`);
ok(r.body.by_intent_type.length === 3 && r.body.brand_sov.length === 3, 'GEO 意图类型与跨品牌 SOV 完整');
const gap = r.body.gap_tasks.find((g) => !g.mentioned) || r.body.gap_tasks[0];
ok(!!gap, '识别出待优化 GEO 缺口任务', gap?.task_key);
r = await call('POST', `/api/v1/tasks/${encodeURIComponent(gap.task_key)}/geo-advice`, {});
ok(r.status === 200 && r.body.validation_status === 'valid' && r.body.content_actions.length >= 2, '生成 GEO 优化建议且原文依据校验通过', r.body.priority);
d = (await call('GET', `/api/v1/tasks/${encodeURIComponent(gap.task_key)}`)).body;
ok(d.geo_advice.length >= 1 && d.geo_advice[0].id === r.body.id, 'GEO 优化建议持久化并随任务详情返回');

// 竞品防幻觉校验测试
const { validateResult } = await import('../server/logic.js');
const vBadComp = validateResult({ summary: 's', brand_mentioned: true, recommended: false, evidence_text: '曜星', citation_urls: ['https://a.example'], risk_flags: [], competitors_mentioned: ['虚构竞品XYZ'] }, { raw_answer: '曜星表现良好', source_url: 'https://a.example' });
ok(vBadComp.status === 'invalid' && vBadComp.errors.some((e) => e.code === 'COMPETITOR_NOT_IN_RAW'), '竞品不在原文中会被校验拦截');

// 批量恢复后再巡检
r = await call('POST', '/api/v1/audit/recover-all', {});
console.log('recover-all submitted', r.body.submitted.length, 'skipped', r.body.skipped.length);
await new Promise((x) => setTimeout(x, 2500));
r = await call('POST', '/api/v1/audit/recover-all', {});
console.log('recover-all round 2', r.body.submitted.length);
await new Promise((x) => setTimeout(x, 500));
await call('POST', '/api/v1/snapshots/rebuild');
r = await call('POST', '/api/v1/audit/run');
console.log('after repair', JSON.stringify(r.body.summary));
console.log('remaining', JSON.stringify(r.body.anomalies.map((a) => `${a.type}:${a.task_key}`)));

srv.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED');
process.exit(fail ? 1 : 0);

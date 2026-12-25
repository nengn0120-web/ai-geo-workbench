import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, all, get, run, tx, nowIso } from './db.js';
import { importSeed, loadSeedFile, counts } from './seed.js';
import { buildStates, filterStates, publicState, overview, runAudit, snapshotDiffs, getState, hydrateResult, hydrateAdvice, geoInsights, ANOMALY_TYPES, STALE_MINUTES } from './logic.js';
import { submit, Conflict } from './runner.js';
import { llmConfig, generateGeoAdvice, AnalyzeError } from './analyzer.js';

const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const API_TOKEN = process.env.API_TOKEN || ''; // 设置后，所有 /api 需带 X-API-Key（演示统一认证入口）

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (!chunks.length) return resolve({});
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
  });
  req.on('error', reject);
});

const fixtureCount = () => get('SELECT COUNT(*) c FROM expected_tasks').c;
const requireData = () => { if (!fixtureCount()) throw Object.assign(new Error('尚未加载数据，请先点击“加载测试数据”'), { status: 409 }); };

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

route('GET', '/api/v1/meta', () => {
  const c = llmConfig();
  const last = get('SELECT imported_at FROM import_log ORDER BY id DESC LIMIT 1');
  return { llm: { mode: c.mode, model: c.mode === 'live' ? c.model : 'rule-based-mock-v1', live_configured: !!c.apiKey }, counts: counts(), last_import: last?.imported_at || null,
    stale_minutes: STALE_MINUTES, anomaly_types: ANOMALY_TYPES, auth_required: !!API_TOKEN };
});
route('POST', '/api/v1/seed/import', async (req) => {
  const body = await readBody(req);
  const reset = new URL(req.url, 'http://x').searchParams.get('reset') === 'true' || body.reset === true;
  const data = body.data || loadSeedFile();
  return importSeed(data, { reset });
});
route('GET', '/api/v1/filters', () => {
  requireData();
  return {
    brands: all(`SELECT DISTINCT brand_id, brand_name FROM assets ORDER BY brand_id`),
    assets: all(`SELECT asset_id, asset_name, brand_id, asset_type FROM assets ORDER BY asset_id`),
    platforms: all(`SELECT DISTINCT platform FROM expected_tasks ORDER BY platform`).map((r) => r.platform),
    dates: all(`SELECT DISTINCT business_date FROM expected_tasks ORDER BY business_date`).map((r) => r.business_date),
  };
});
route('GET', '/api/v1/dashboard/overview', (req) => { requireData(); return overview(Object.fromEntries(new URL(req.url, 'http://x').searchParams)); });
route('GET', '/api/v1/tasks', (req) => {
  requireData();
  const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const rows = filterStates(buildStates(), q).map(publicState);
  const page = Math.max(1, Number(q.page || 1)), size = Math.min(500, Number(q.page_size || 200));
  return { total: rows.length, page, page_size: size, items: rows.slice((page - 1) * size, page * size) };
});
route('GET', '/api/v1/tasks/:key', (req, { key }) => {
  requireData();
  const s = getState(decodeURIComponent(key));
  if (!s) throw Object.assign(new Error('任务不存在'), { status: 404 });
  const { attempts, caps, results, cap } = s._raw;
  const pub = publicState(s);
  return {
    task: pub,
    attempts: [...attempts].reverse(),
    captures: caps,
    results: [...results].reverse(),
    capture: cap,
    active_result: s._raw.active,
    repairs: all(`SELECT * FROM repair_log WHERE task_key=? ORDER BY id DESC`, s.task_key).map((r) => ({ ...r, before_state: JSON.parse(r.before_state || 'null'), after_state: JSON.parse(r.after_state || 'null') })),
    geo_advice: all(`SELECT * FROM geo_recommendations WHERE task_key=? ORDER BY id DESC`, s.task_key).map(hydrateAdvice),
    asset: get('SELECT * FROM assets WHERE asset_id=?', s.asset_id),
  };
});
const wrap = (kind) => async (req, { key }) => {
  requireData();
  const b = await readBody(req);
  return submit(decodeURIComponent(key), kind, { mode: b.mode, simulateFailure: !!b.simulate_failure, trigger: b.trigger || 'manual' });
};
route('POST', '/api/v1/tasks/:key/reanalyze', wrap('reanalyze'));
route('POST', '/api/v1/tasks/:key/recover', async (req, { key }) => {
  requireData();
  const b = await readBody(req);
  const k = decodeURIComponent(key);
  const s = getState(k);
  if (!s) throw Object.assign(new Error('任务不存在'), { status: 404 });
  const kind = { recollect: 'recollect', reanalyze: 'reanalyze', dedupe: 'dedupe' }[s.recovery_plan];
  if (!kind) {
    if (s.recovery_plan === 'wait') throw new Conflict('任务已有进行中的执行，请勿重复提交', s.latest_attempt?.attempt_id);
    const msgs = { none: '任务已有效完成，无需修复', manual: '没有可用的补采夹具，需人工处理' };
    return { noop: true, plan: s.recovery_plan, message: msgs[s.recovery_plan] };
  }
  return { plan: s.recovery_plan, ...submit(k, kind, { mode: b.mode, simulateFailure: !!b.simulate_failure, trigger: b.trigger || 'manual-recover' }) };
});
route('POST', '/api/v1/audit/run', async (req) => {
  requireData();
  const b = await readBody(req);
  const r = runAudit({ asOf: b.as_of });
  const row = run(`INSERT INTO audit_runs(started_at,as_of,summary,anomalies) VALUES (?,?,?,?)`, nowIso(), r.summary.as_of, JSON.stringify(r.summary), JSON.stringify(r.anomalies));
  return { run_id: Number(row.lastInsertRowid), ...r };
});
route('GET', '/api/v1/audit/latest', () => {
  const r = get('SELECT * FROM audit_runs ORDER BY run_id DESC LIMIT 1');
  return r ? { run_id: r.run_id, started_at: r.started_at, summary: JSON.parse(r.summary), anomalies: JSON.parse(r.anomalies) } : null;
});
route('POST', '/api/v1/audit/recover-all', async (req) => {
  requireData();
  const b = await readBody(req);
  const limit = Math.min(200, Number(b.limit || 200));
  const items = buildStates().filter((s) => ['recollect', 'reanalyze', 'dedupe'].includes(s.recovery_plan)).slice(0, limit);
  const out = { submitted: [], skipped: [] };
  for (const s of items) {
    try { out.submitted.push({ task_key: s.task_key, plan: s.recovery_plan, ...submit(s.task_key, s.recovery_plan, { mode: b.mode, trigger: 'batch-recover' }) }); }
    catch (e) { out.skipped.push({ task_key: s.task_key, reason: e.message }); }
  }
  return out;
});
route('GET', '/api/v1/snapshots', () => { requireData(); return snapshotDiffs(); });
route('POST', '/api/v1/snapshots/rebuild', () => {
  requireData();
  const diffs = snapshotDiffs().filter((d) => !d.consistent);
  tx(() => {
    for (const d of diffs) {
      run(`UPDATE metric_snapshots SET reported_completed=?, reported_mention_rate=?, expected_tasks=?, generated_at=? WHERE brand_id=? AND platform=? AND business_date=?`,
        d.computed.completed, d.computed.mention_rate, d.computed.expected, nowIso(), d.brand_id, d.platform, d.business_date);
      run(`INSERT INTO repair_log(task_key,action,status,before_state,after_state,detail,created_at,finished_at) VALUES (?,?,?,?,?,?,?,?)`,
        null, 'rebuild_snapshot', 'done', JSON.stringify(d.reported), JSON.stringify(d.computed), `${d.brand_id}/${d.platform}/${d.business_date}`, nowIso(), nowIso());
    }
  });
  return { rebuilt: diffs.length };
});
route('GET', '/api/v1/repairs', () => all(`SELECT * FROM repair_log ORDER BY id DESC LIMIT 200`).map((r) => ({ ...r, before_state: JSON.parse(r.before_state || 'null'), after_state: JSON.parse(r.after_state || 'null') })));
route('GET', '/api/v1/geo/insights', (req) => { requireData(); return geoInsights(Object.fromEntries(new URL(req.url, 'http://x').searchParams)); });
route('GET', '/api/v1/geo/advice', () => all(`SELECT * FROM geo_recommendations ORDER BY id DESC LIMIT 100`).map(hydrateAdvice));
route('POST', '/api/v1/tasks/:key/geo-advice', async (req, { key }) => {
  requireData();
  const b = await readBody(req);
  const k = decodeURIComponent(key);
  const s = getState(k);
  if (!s) throw Object.assign(new Error('任务不存在'), { status: 404 });
  if (!s._raw.cap) throw Object.assign(new Error('该任务尚无原始采集回答，请先补采后再生成 GEO 建议'), { status: 422 });
  const asset = get('SELECT * FROM assets WHERE asset_id=?', s.asset_id);
  let res;
  try {
    res = await generateGeoAdvice({ task: s, asset, cap: s._raw.cap, activeResult: s._raw.active }, { mode: b.mode });
  } catch (e) {
    throw Object.assign(new Error(e instanceof AnalyzeError ? `${e.code}: ${e.message}` : e.message), { status: 502 });
  }
  const o = res.output;
  const t = nowIso();
  const row = run(`INSERT INTO geo_recommendations(task_key,model_mode,model_name,priority,gap_diagnosis,content_actions,target_keywords,authority_sources,grounded_evidence,validation_status,created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    k, res.model_mode, res.model_name, o.priority, o.gap_diagnosis, JSON.stringify(o.content_actions),
    JSON.stringify(o.target_keywords), JSON.stringify(o.authority_sources), o.grounded_evidence, res.validation_status, t);
  return hydrateAdvice(get('SELECT * FROM geo_recommendations WHERE id=?', Number(row.lastInsertRowid)));
});

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (API_TOKEN && req.headers['x-api-key'] !== API_TOKEN) return send(res, 401, { error: 'unauthorized', message: '缺少或错误的 X-API-Key' });
        for (const r of routes) {
          const m = r.method === req.method && url.pathname.match(r.re);
          if (m) return send(res, 200, await r.handler(req, m.groups || {}));
        }
        return send(res, 404, { error: 'not_found', message: `${req.method} ${url.pathname}` });
      }
      let f = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
      if (!f.startsWith(PUBLIC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUBLIC, 'index.html');
      res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      fs.createReadStream(f).pipe(res);
    } catch (e) {
      const code = e instanceof Conflict ? 409 : e.status || 500;
      if (code === 500) console.error(e);
      send(res, code, { error: code === 409 ? 'conflict' : code === 500 ? 'internal_error' : 'bad_request', message: e.message, attempt_id: e.attempt_id });
    }
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('index.js')) {
  const port = Number(process.env.PORT || 8000);
  createServer().listen(port, () => console.log(`AI 数据采集与分析工作台: http://localhost:${port}  (LLM_MODE=${llmConfig().mode})`));
}

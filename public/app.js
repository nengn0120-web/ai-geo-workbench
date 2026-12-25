const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (v) => (v == null ? '—' : (v * 100).toFixed(1) + '%');
const API = '/api/v1';
let meta = null, filtersData = null, tab = 'overview', currentTask = null, pollTimer = null;
const F = { brand_id: '', asset_id: '', platform: '', business_date: '' };

const FLAG_LABEL = {
  missing_task: '缺失', collection_failed: '采集失败', analysis_failed: '分析失败', running_stale: '运行卡住', queued_stale: '排队超时',
  completed_without_result: '完成无结果', invalid_evidence: '证据无法追溯', unsupported_citation: '引用不符', duplicate_attempt: '重复执行', aggregate_inconsistency: '报表不一致',
};
const STATE_LABEL = { completed: '已完成', running: '运行中', queued: '排队中', collection_failed: '采集失败', analysis_failed: '分析失败', superseded: '已取代' };
const PLAN_LABEL = { recollect: '补采并解析', reanalyze: '重新解析', dedupe: '折叠重复投递', none: '无需修复', wait: '执行中', manual: '需人工处理', rebuild_snapshot: '重建快照' };

async function api(method, path, body) {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.message || r.statusText); e.status = r.status; throw e; }
  return j;
}
function toast(msg, err) {
  const d = document.createElement('div'); d.textContent = msg; if (err) d.className = 'err';
  $('#toast').appendChild(d); setTimeout(() => d.remove(), 3500);
}
const qs = (o) => '?' + new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v))).toString();
const flagBadge = (f) => `<span class="badge b-bad">${esc(FLAG_LABEL[f] || f)}</span>`;
const stateBadge = (st) => `<span class="badge ${{ completed: 'b-ok', running: 'b-info', queued: 'b-info', superseded: '' }[st] ?? 'b-bad'}">${esc(STATE_LABEL[st] || st)}</span>`;
const statusBadge = (s) => ({ valid: '<span class="badge b-ok">有效完成</span>', anomaly: '<span class="badge b-bad">异常</span>', in_progress: '<span class="badge b-info spin">进行中</span>' }[s]);

/* ---------------- 初始化 ---------------- */
async function loadMeta() {
  meta = await api('GET', '/meta');
  const b = $('#llmBadge');
  b.textContent = meta.llm.mode === 'live' ? `Live · ${meta.llm.model}` : `Mock · ${meta.llm.model}`;
  b.className = 'badge ' + (meta.llm.mode === 'live' ? 'b-warn' : 'b-pri');
  const has = meta.counts.expected_tasks > 0;
  $('#empty').classList.toggle('hidden', has);
  $('#filters').classList.toggle('hidden', !has);
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('hidden', !has || p.id !== 'tab-' + tab));
  if (!has) return false;
  filtersData = await api('GET', '/filters');
  buildFilters();
  return true;
}
function opt(v, t, sel) { return `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(t)}</option>`; }
function buildFilters() {
  const d = filtersData;
  $('#fBrand').innerHTML = opt('', '全部品牌') + d.brands.map((b) => opt(b.brand_id, b.brand_name, F.brand_id === b.brand_id)).join('');
  const assets = d.assets.filter((a) => !F.brand_id || a.brand_id === F.brand_id);
  $('#fAsset').innerHTML = opt('', '全部') + assets.map((a) => opt(a.asset_id, `${a.asset_type === 'brand' ? '[品牌] ' : ''}${a.asset_name}`, F.asset_id === a.asset_id)).join('');
  $('#fPlatform').innerHTML = opt('', '全部平台') + d.platforms.map((p) => opt(p, p, F.platform === p)).join('');
  $('#fDate').innerHTML = opt('', '全部日期') + d.dates.map((p) => opt(p, p, F.business_date === p)).join('');
  $('#fFlag').innerHTML = opt('', '全部') + Object.entries(FLAG_LABEL).map(([k, v]) => opt(k, v)).join('');
}
async function importSeed(reset) {
  if (reset && !confirm('将清空数据库（包括已做的修复）并重新导入初始数据，确认？')) return;
  try {
    const r = await api('POST', '/seed/import' + (reset ? '?reset=true' : ''));
    const t = r.tables.expected_tasks, a = r.tables.task_attempts;
    toast(`导入完成：应有任务 新增${t.inserted}/跳过${t.skipped}，执行记录 新增${a.inserted}/跳过${a.skipped}，拒绝 ${r.rejected.length}`);
    await refresh();
  } catch (e) { toast(e.message, true); }
}

/* ---------------- 总览 ---------------- */
async function renderOverview() {
  const [o, snaps] = await Promise.all([api('GET', '/dashboard/overview' + qs(F)), api('GET', '/snapshots')]);
  const t = o.totals;
  const kpi = (l, v, s) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s || '&nbsp;'}</div></div>`;
  const funnel = (k, l) => `<span class="step ${t[k] === t.expected ? 'on' : ''}">${l} ${t[k]}/${t.expected}</span>`;
  const rows = (arr, nameFn) => `<table><tr><th>维度</th><th>应有</th><th>有效完成</th><th>完成率</th><th>异常</th><th>提及率</th><th>推荐率</th></tr>${arr.map((r) => `
    <tr><td>${esc(nameFn(r))}</td><td>${r.expected}</td><td>${r.valid}</td>
    <td><div class="row"><div class="bar"><i style="width:${(r.completion_rate || 0) * 100}%"></i></div>${pct(r.completion_rate)}</div></td>
    <td>${r.anomaly}</td><td><b>${pct(r.mention_rate)}</b></td><td>${pct(r.recommend_rate)}</td></tr>`).join('')}</table>`;
  const bad = snaps.filter((s) => !s.consistent && (!F.brand_id || s.brand_id === F.brand_id) && (!F.platform || s.platform === F.platform) && (!F.business_date || s.business_date === F.business_date));
  $('#tab-overview').innerHTML = `
    <div class="kpis">
      ${kpi('应有任务数', t.expected, '12 资产 × 3 平台 × 4 日期')}
      ${kpi('有效完成数', `<span style="color:var(--ok)">${t.valid}</span>`, '有结果且证据/引用校验通过')}
      ${kpi('异常任务数', `<span style="color:var(--bad)">${t.anomaly}</span>`, `其中进行中 ${t.in_progress}`)}
      ${kpi('完成率', pct(t.completion_rate), '有效完成 / 应有')}
      ${kpi('品牌/产品提及率', pct(t.mention_rate), '被提及 / 有效完成')}
      ${kpi('推荐率', pct(t.recommend_rate), '被推荐 / 有效完成')}
    </div>
    <div class="card"><h3>四个口径的区别（同一筛选范围）</h3>
      <div class="steps">${funnel('executed', '已执行（有执行记录）')}${funnel('collected', '已采集（有有效原始回答）')}${funnel('analyzed', '已分析（有结构化结果）')}${funnel('valid', '有效完成（证据+引用校验通过）')}</div>
      <div class="muted">只有“有效完成”计入完成率与提及率；重复 attempt 按 task_key 去重，不按行数统计。</div></div>
    <div class="grid2">
      <div class="card"><h3>按 AI 平台对比</h3>${rows(o.by_platform, (r) => r.key)}</div>
      <div class="card"><h3>按品牌对比</h3>${rows(o.by_brand, (r) => r.name)}</div>
      <div class="card"><h3>按业务日期</h3>${rows(o.by_date, (r) => r.key)}</div>
      <div class="card"><h3>异常分布</h3><table>${Object.entries(o.flag_counts).map(([k, v]) => `<tr><td>${flagBadge(k)}</td><td>${v}</td></tr>`).join('') || '<tr><td class="muted">无异常</td></tr>'}</table></div>
    </div>
    <div class="card"><h3>报表快照核对（metric_snapshots vs 明细重算）：${bad.length ? `<span class="badge b-bad">${bad.length} 行不一致</span>` : '<span class="badge b-ok">全部一致</span>'}</h3>
      ${bad.length ? `<table><tr><th>品牌</th><th>平台</th><th>日期</th><th>快照</th><th>明细重算</th><th>原因</th></tr>${bad.map((s) => `<tr><td>${s.brand_id}</td><td>${s.platform}</td><td>${s.business_date}</td>
      <td>完成 ${s.reported.completed} / 提及率 ${s.reported.mention_rate ?? '空'}</td><td>完成 ${s.computed.completed} / 提及率 ${s.computed.mention_rate ?? '空'}</td><td>${esc(s.reasons.join('；'))}</td></tr>`).join('')}</table>` : ''}
    </div>`;
}

/* ---------------- 任务列表 ---------------- */
async function renderTasks() {
  const q = { ...F, status: $('#fStatus').value, flag: $('#fFlag').value, q: $('#fQ').value };
  const r = await api('GET', '/tasks' + qs(q));
  $('#taskCount').textContent = `共 ${r.total} 条`;
  $('#taskTable').innerHTML = `<tr><th>业务键 task_key</th><th>提问</th><th>状态</th><th>最近执行</th><th>尝试</th><th>失败原因 / 异常</th><th>提及</th></tr>` +
    r.items.map((s) => `<tr class="click" data-key="${esc(s.task_key)}">
      <td class="mono">${esc(s.task_key)}<div class="muted">${esc(s.asset_name)}</div></td><td>${esc(s.question)}</td>
      <td>${statusBadge(s.status)}${s.overdue ? ' <span class="badge b-warn">已逾期</span>' : ''}</td>
      <td>${s.latest_attempt ? stateBadge(s.latest_attempt.state) : '<span class="muted">无</span>'}</td>
      <td>${s.attempts_count}</td>
      <td>${s.flags.map(flagBadge).join(' ')}${s.last_error ? `<div class="muted mono">${esc(s.last_error)}</div>` : ''}</td>
      <td>${s.mentioned == null ? '—' : s.mentioned ? '✔ 是' + (s.recommended ? ' · 推荐' : '') : '✘ 否'}</td></tr>`).join('');
  document.querySelectorAll('#taskTable tr.click').forEach((tr) => (tr.onclick = () => openTask(tr.dataset.key)));
  if (r.items.some((s) => s.status === 'in_progress')) schedulePoll();
}

/* ---------------- 详情 ---------------- */
function highlight(raw, ev) {
  if (!ev || !raw) return esc(raw);
  const i = raw.indexOf(ev);
  if (i < 0) return esc(raw);
  return esc(raw.slice(0, i)) + '<mark>' + esc(ev) + '</mark>' + esc(raw.slice(i + ev.length));
}
const stSnap = (s) => s ? `<div class="kv"><div>状态</div><div>${statusBadge(s.status)}</div><div>异常</div><div>${(s.flags || []).map(flagBadge).join(' ') || '无'}</div>
  <div>有效完成</div><div>${s.valid ? '是' : '否'}</div><div>尝试数</div><div>${s.attempts_count}</div><div>结果版本</div><div>${s.result_version ?? '—'} ${s.result_mode || ''}</div><div>校验</div><div>${s.validation || '—'}</div></div>` : '—';

async function openTask(key) {
  currentTask = key;
  $('#drawer').classList.remove('hidden');
  await renderDetail();
}
async function renderDetail() {
  if (!currentTask) return;
  let d;
  try { d = await api('GET', '/tasks/' + encodeURIComponent(currentTask)); } catch (e) { toast(e.message, true); return; }
  const t = d.task, cap = d.capture, res = d.active_result;
  $('#dTitle').textContent = t.task_key;
  const busy = t.status === 'in_progress';
  const live = meta.llm.live_configured;
  $('#dBody').innerHTML = `
    <div class="row">${statusBadge(t.status)} ${t.flags.map(flagBadge).join(' ')} ${t.overdue ? '<span class="badge b-warn">已逾期（T+2 12:00）</span>' : ''}</div>
    <div class="steps">${[['executed', '已执行'], ['collected', '已采集'], ['analyzed', '已分析'], ['valid', '有效完成']].map(([k, l]) => `<span class="step ${t[k] ? 'on' : ''}">${l}</span>`).join('')}</div>
    <div class="kv"><div>资产</div><div>${esc(t.asset_name)}（${esc(t.brand_name)}）</div><div>平台 / 日期</div><div>${esc(t.platform)} / ${esc(t.business_date)}</div>
      <div>提问</div><div>${esc(t.question)}</div><div>应交付时间</div><div>${esc(t.due_at)}</div>
      ${t.flags.map((f) => `<div>${esc(FLAG_LABEL[f])}</div><div>${esc(t.flag_details[f] || '')}</div>`).join('')}</div>

    <h4>操作</h4>
    <div class="row">
      <select id="aMode"><option value="">模型：服务端默认（${meta.llm.mode}）</option><option value="mock">Mock</option><option value="live" ${live ? '' : 'disabled'}>Live${live ? '' : '（未配置密钥）'}</option></select>
      <label><input type="checkbox" id="aFail"> 模拟解析失败（演示失败状态保留）</label>
    </div>
    <div class="row" style="margin-top:8px">
      <button class="primary" id="btnReanalyze" ${busy || !t.collected ? 'disabled' : ''}>重新解析（AI）</button>
      <button id="btnRecover" ${['none', 'wait', 'manual'].includes(t.recovery_plan) ? 'disabled' : ''}>修复：${esc(PLAN_LABEL[t.recovery_plan])}</button>
      ${busy ? '<span class="badge b-info spin">任务执行中…</span>' : ''}
    </div>

    <h4>原始回答 ${cap ? `<span class="muted">（${esc(cap.capture_id)} · ${esc(cap.source_kind)} · ${esc(cap.captured_at)}）</span>` : ''}</h4>
    ${cap ? `<div class="raw">${highlight(cap.raw_answer, res?.evidence_text)}</div><div class="muted">来源链接：<span class="mono">${esc(cap.source_url)}</span>　${res?.evidence_text && cap.raw_answer.includes(res.evidence_text) ? '黄色高亮 = 证据原文' : ''}</div>` : '<div class="muted">暂无原始回答（需补采）</div>'}

    <h4>结构化结论 ${res ? `<span class="badge ${res.model_mode === 'live' ? 'b-warn' : res.model_mode === 'mock' ? 'b-pri' : ''}">${esc(res.model_mode)} · ${esc(res.model_name)} · v${res.result_version}</span>` : ''}</h4>
    ${res ? `<div class="kv"><div>summary</div><div>${esc(res.summary)}</div><div>brand_mentioned</div><div>${res.brand_mentioned}</div><div>recommended</div><div>${res.recommended}</div>
      <div>sentiment</div><div>${esc(res.sentiment)}</div><div>evidence_text</div><div>${esc(res.evidence_text)}</div>
      <div>citation_urls</div><div class="mono">${res.citation_urls.map(esc).join('<br>') || '[]'}</div>
      <div>competitors</div><div>${(res.competitors_mentioned || []).length ? res.competitors_mentioned.map((x) => `<span class="badge b-info">${esc(x)}</span>`).join(' ') : '<span class="muted">无同框竞品点名</span>'}</div>
      <div>risk_flags</div><div>${res.risk_flags.map((x) => `<span class="badge b-warn">${esc(x)}</span>`).join(' ') || '[]'}</div>
      <div>校验</div><div>${res.validation_status === 'valid' ? '<span class="badge b-ok">证据与引用校验通过</span>' : `<span class="badge b-bad">${esc(res.validation_status)}</span> ${esc(JSON.stringify(t.validation?.errors || res.validation_errors))}`}</div></div>` : '<div class="muted">暂无分析结果</div>'}

    <h4>GEO 优化建议 <button id="btnGeoAdvice" class="ghost" style="margin-left:8px" ${!t.collected ? 'disabled' : ''}>生成 GEO 建议（AI）</button></h4>
    ${(d.geo_advice || []).length ? d.geo_advice.slice(0, 2).map(renderAdviceCard).join('') : '<div class="muted">尚未生成 GEO 优化建议；点击上方按钮基于原文与资产卖点生成（自动持久化）。</div>'}

    <h4>分析结果版本历史</h4>
    <table><tr><th>版本</th><th>模式</th><th>状态</th><th>提及</th><th>时间</th><th>备注</th></tr>${d.results.map((r) => `<tr><td>v${r.result_version}</td><td>${esc(r.model_mode)}</td>
      <td><span class="badge ${r.validation_status === 'valid' ? 'b-ok' : 'b-bad'}">${esc(r.validation_status)}</span></td><td>${r.brand_mentioned ?? '—'}</td><td class="mono">${esc(r.analyzed_at)}</td>
      <td class="mono">${esc(r.error_message || r.validation_errors.map((e) => e.code).join(','))}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">无</td></tr>'}</table>

    <h4>执行历史（attempts：${d.attempts.length}）</h4>
    <table><tr><th>attempt</th><th>#</th><th>状态</th><th>错误码</th><th>来源</th><th>排队时间</th><th>结束</th></tr>${d.attempts.map((a) => `<tr><td class="mono">${esc(a.attempt_id)}</td><td>${a.attempt_no}</td>
      <td>${stateBadge(a.state)}${a.dedup_flag ? ' <span class="badge">已折叠</span>' : ''}</td><td class="mono">${esc(a.error_code || '')}</td><td>${esc(a.source_mode || '')}</td><td class="mono">${esc(a.queued_at || '')}</td><td class="mono">${esc(a.finished_at || '')}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">无任何执行记录</td></tr>'}</table>

    <h4>修复记录（前后状态）</h4>
    ${d.repairs.map((r) => `<div class="card"><div class="row"><b>${esc(PLAN_LABEL[r.action] || r.action)}</b> <span class="badge ${r.status === 'done' ? 'b-ok' : r.status === 'failed' ? 'b-bad' : 'b-info'}">${esc(r.status)}</span>
      <span class="muted mono">${esc(r.created_at)} · ${esc(r.attempt_id || '')} · ${esc(r.detail || '')}</span></div>
      <div class="diffcols"><div><b>修复前</b>${stSnap(r.before_state)}</div><div><b>修复后</b>${stSnap(r.after_state)}</div></div></div>`).join('') || '<div class="muted">暂无</div>'}`;

  const body = () => ({ mode: $('#aMode').value || undefined, simulate_failure: $('#aFail').checked });
  $('#btnReanalyze').onclick = () => act('POST', `/tasks/${encodeURIComponent(t.task_key)}/reanalyze`, body());
  $('#btnRecover').onclick = () => act('POST', `/tasks/${encodeURIComponent(t.task_key)}/recover`, body());
  $('#btnGeoAdvice').onclick = async () => {
    const b = $('#btnGeoAdvice'); b.disabled = true; b.textContent = '生成中…';
    try {
      await api('POST', `/tasks/${encodeURIComponent(t.task_key)}/geo-advice`, { mode: $('#aMode').value || undefined });
      toast('GEO 优化建议已生成并持久化');
      await renderDetail();
      if (tab === 'geo') await renderGeo();
    } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = '生成 GEO 建议（AI）'; }
  };
  if (busy) schedulePoll();
}
async function act(method, path, body) {
  try {
    const r = await api(method, path, body);
    toast(r.noop ? r.message : `已提交：${r.attempt_id || r.kind}（后台异步执行）`);
  } catch (e) { toast(e.status === 409 ? `重复提交被拒绝：${e.message}` : e.message, true); }
  await renderDetail(); schedulePoll(); if (tab !== 'overview') renderTab(true);
}
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    await renderTab(true);
    if (currentTask && !$('#drawer').classList.contains('hidden')) await renderDetail();
  }, 1200);
}

/* ---------------- 巡检 ---------------- */
let lastAudit = null;
async function renderAudit(keep) {
  if (!keep || !lastAudit) { lastAudit = await api('GET', '/audit/latest').catch(() => null); }
  const repairs = await api('GET', '/repairs');
  const a = lastAudit;
  const sm = a?.summary;
  $('#tab-audit').innerHTML = `
    <div class="card"><div class="row">
      <button class="primary" id="btnAudit">运行巡检</button>
      <label>统计时点 as_of（可选，模拟“T+2 12:00 前”）<input id="asOf" placeholder="2026-10-14T11:00:00" style="width:190px" value="${esc(a?.summary?.as_of_input || '')}"></label>
      <button id="btnRecoverAll" ${a ? '' : 'disabled'}>一键修复全部可修复项</button>
      <button id="btnRebuild" ${a ? '' : 'disabled'}>重建不一致的报表快照</button>
      <span class="muted">卡住阈值 ${meta.stale_minutes} 分钟</span></div></div>
    ${a ? `
    <div class="kpis">
      <div class="kpi"><div class="l">应有任务</div><div class="v">${sm.expected}</div></div>
      <div class="kpi"><div class="l">有效完成</div><div class="v" style="color:var(--ok)">${sm.valid}</div></div>
      <div class="kpi"><div class="l">尚无有效结果</div><div class="v" style="color:var(--bad)">${sm.not_valid}</div><div class="s">其中逾期 ${sm.overdue_not_valid}</div></div>
      <div class="kpi"><div class="l">异常任务</div><div class="v">${sm.anomalous_tasks}</div></div>
      <div class="kpi"><div class="l">快照不一致</div><div class="v">${sm.snapshot_inconsistent}</div></div>
    </div>
    <div class="card"><h3>按异常类型（巡检 #${a.run_id}，${esc(a.started_at || a.summary.as_of)}）</h3><div class="row">${Object.entries(sm.by_type).map(([k, v]) => `<span class="badge b-bad">${esc(FLAG_LABEL[k] || k)} ${v}</span>`).join(' ') || '<span class="badge b-ok">无异常</span>'}</div></div>
    <div class="card scroll"><table><tr><th>类型</th><th>对象</th><th>说明</th><th>建议处理</th><th></th></tr>
    ${a.anomalies.map((x) => `<tr><td>${flagBadge(x.type)}${x.superseded ? ' <span class="badge">历史版本·已取代</span>' : ''}</td>
      <td class="mono">${x.task_key ? `<a href="#" data-open="${esc(x.task_key)}">${esc(x.task_key)}</a>` : esc(`${x.brand_id}|${x.platform}|${x.business_date}`)}</td>
      <td>${esc(x.detail)}${x.overdue ? ' <span class="badge b-warn">逾期</span>' : ''}</td><td>${esc(PLAN_LABEL[x.recovery_plan] || x.recovery_plan)}</td>
      <td style="white-space:nowrap">${x.task_key && !x.superseded && !['none', 'wait', 'manual'].includes(x.recovery_plan) ? `<button data-recover="${esc(x.task_key)}">修复</button>` : ''}</td></tr>`).join('')}</table></div>` : '<div class="card muted">还没有巡检记录，点击“运行巡检”。</div>'}
    <div class="card"><h3>修复日志（保存前后状态）</h3><table><tr><th>时间</th><th>任务</th><th>动作</th><th>状态</th><th>前 → 后</th></tr>
    ${repairs.map((r) => `<tr><td class="mono">${esc(r.created_at)}</td><td class="mono">${esc(r.task_key || '(快照)')}</td><td>${esc(PLAN_LABEL[r.action] || r.action)}</td>
      <td><span class="badge ${r.status === 'done' ? 'b-ok' : r.status === 'failed' ? 'b-bad' : 'b-info'}">${esc(r.status)}</span></td>
      <td>${r.task_key ? `${r.before_state?.valid ? '有效' : '无效'}/${(r.before_state?.flags || []).join(',') || '无异常'} → ${r.after_state ? (r.after_state.valid ? '有效' : '无效') + '/' + ((r.after_state.flags || []).join(',') || '无异常') : '…'}` : `${esc(JSON.stringify(r.before_state))} → ${esc(JSON.stringify(r.after_state))}`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">暂无</td></tr>'}</table></div>`;

  $('#btnAudit').onclick = async () => {
    const asOf = $('#asOf').value.trim();
    try { lastAudit = await api('POST', '/audit/run', asOf ? { as_of: asOf } : {}); if (asOf) lastAudit.summary.as_of_input = asOf; toast('巡检完成'); } catch (e) { toast(e.message, true); }
    renderAudit(true);
  };
  const reAudit = async () => { const asOf = $('#asOf')?.value.trim(); lastAudit = await api('POST', '/audit/run', asOf ? { as_of: asOf } : {}); renderAudit(true); };
  $('#btnRecoverAll') && ($('#btnRecoverAll').onclick = async () => {
    try { const r = await api('POST', '/audit/recover-all', {}); toast(`已提交 ${r.submitted.length} 个修复任务，跳过 ${r.skipped.length}`); } catch (e) { toast(e.message, true); }
    poll2(reAudit);
  });
  $('#btnRebuild') && ($('#btnRebuild').onclick = async () => { const r = await api('POST', '/snapshots/rebuild'); toast(`已重建 ${r.rebuilt} 行快照`); await reAudit(); });
  document.querySelectorAll('[data-recover]').forEach((b) => (b.onclick = async () => {
    try { const r = await api('POST', `/tasks/${encodeURIComponent(b.dataset.recover)}/recover`, {}); toast(r.noop ? r.message : `已提交 ${r.attempt_id || r.kind}`); } catch (e) { toast(e.message, true); }
    poll2(reAudit);
  }));
  document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = (e) => { e.preventDefault(); openTask(b.dataset.open); }));
}
function poll2(fn) { let n = 0; const iv = setInterval(async () => { await fn(); if (++n >= 5) clearInterval(iv); }, 1500); }

/* ---------------- GEO 洞察与优化 ---------------- */
const SENT_LABEL = { positive: '正面', neutral: '中性', negative: '负面', not_mentioned: '未提及' };
const SENT_CLS = { positive: 'seg-pos', neutral: 'seg-neu', negative: 'seg-neg', not_mentioned: 'seg-nm' };
const PLAT_COLOR = { ChatGPT: '#2563eb', Gemini: '#16a34a', Perplexity: '#d97706' };

function renderAdviceCard(adv) {
  if (!adv) return '';
  const pCls = adv.priority === 'high' ? 'b-bad' : adv.priority === 'medium' ? 'b-warn' : 'b-ok';
  const pText = adv.priority === 'high' ? '高优先' : adv.priority === 'medium' ? '中优先' : '常规维护';
  return `<div class="advice-box">
    <div class="row" style="margin-bottom:8px">
      <span class="badge ${pCls}">${pText}</span>
      <span class="badge ${adv.model_mode === 'live' ? 'b-warn' : 'b-pri'}">${esc(adv.model_mode)} · ${esc(adv.model_name)}</span>
      <span class="badge ${adv.validation_status === 'valid' ? 'b-ok' : 'b-warn'}">${adv.validation_status === 'valid' ? '已核对原文' : '未严格匹配原文'}</span>
      <span class="muted mono">${esc(adv.created_at)}</span>
    </div>
    <div class="adv-sec"><div class="adv-t">问题诊断（为什么没被 AI 推荐）</div><div>${esc(adv.gap_diagnosis)}</div></div>
    <div class="adv-sec"><div class="adv-t">怎么改（给品牌运营的可执行动作）</div><ol>${(adv.content_actions || []).map((a) => `<li>${esc(a)}</li>`).join('')}</ol></div>
    <div class="adv-sec"><div class="adv-t">建议覆盖关键词</div><div class="kw-list">${(adv.target_keywords || []).map((k) => `<span class="badge b-info">${esc(k)}</span>`).join('')}</div></div>
    <div class="adv-sec"><div class="adv-t">建议更新的发布渠道</div><ul>${(adv.authority_sources || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>
    <div class="adv-quote"><b>判断依据（AI 回答原文）：</b>「${esc(adv.grounded_evidence)}」</div>
  </div>`;
}

function renderTrendSvg(trends, platforms) {
  if (!trends.length) return '<div class="muted">暂无趋势数据</div>';
  const W = 680, H = 220, padL = 44, padR = 24, padT = 18, padB = 34;
  const cw = W - padL - padR, ch = H - padT - padB;
  const xAt = (i) => padL + (trends.length === 1 ? cw / 2 : (i / (trends.length - 1)) * cw);
  const yAt = (v) => padT + (1 - (v ?? 0)) * ch;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((v) => {
    const y = yAt(v).toFixed(1);
    return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e3e7ef" stroke-dasharray="3,3"/><text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" font-size="11" fill="#6b7385">${Math.round(v * 100)}%</text>`;
  }).join('');
  const xLabels = trends.map((t, i) => `<text x="${xAt(i).toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="11" fill="#6b7385">${esc(t.date.slice(5))}</text>`).join('');
  const series = platforms.map((p) => {
    const color = PLAT_COLOR[p] || '#6366f1';
    const pts = trends.map((t, i) => ({ x: xAt(i), y: yAt(t.platforms[p]?.mention_rate), v: t.platforms[p]?.mention_rate })).filter((pt) => pt.v != null);
    if (!pts.length) return '';
    const d = pts.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const dots = pts.map((pt) => `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"><title>${esc(p)}: ${(pt.v * 100).toFixed(1)}%</title></circle>
      <text x="${pt.x.toFixed(1)}" y="${(pt.y - 8).toFixed(1)}" text-anchor="middle" font-size="10" fill="${color}">${Math.round(pt.v * 100)}%</text>`).join('');
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.2"/>${dots}`;
  }).join('');
  const legend = platforms.map((p) => `<span><i style="background:${PLAT_COLOR[p] || '#6366f1'}"></i>${esc(p)}</span>`).join('');
  return `<div class="legend">${legend}</div><div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}">${grid}${xLabels}${series}</svg></div>`;
}

async function renderGeo() {
  const g = await api('GET', '/geo/insights' + qs(F));
  const k = g.kpis;
  const kpi = (l, v, s) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s || '&nbsp;'}</div></div>`;
  const sentBar = `<div class="segbar">${g.sentiment.map((s) => `<span class="${SENT_CLS[s.key]}" style="width:${(s.rate || 0) * 100}%" title="${SENT_LABEL[s.key]}: ${s.count} (${pct(s.rate)})"></span>`).join('')}</div>
    <div class="row">${g.sentiment.map((s) => `<span class="badge">${SENT_LABEL[s.key]} ${s.count} (${pct(s.rate)})</span>`).join('')}</div>`;
  const platHeads = g.platforms.map((p) => `<th>${esc(p)} 提及/推荐</th>`).join('');

  $('#tab-geo').innerHTML = `
    <div class="kpis">
      ${kpi('AI 可见度（提及率）', `<span style="color:var(--pri)">${pct(k.visibility_rate)}</span>`, `有效样本 ${k.valid}/${k.expected}`)}
      ${kpi('推荐转化率', `<span style="color:var(--ok)">${pct(k.recommend_conversion)}</span>`, `推荐 ${pct(k.recommend_rate)} / 提及 ${pct(k.visibility_rate)}`)}
      ${kpi('正面情感占比', pct(k.positive_rate), '有效回答中 positive 占比')}
      ${kpi('官网信源占比', pct(k.official_citation_rate), `共 ${k.total_citations} 条有效引用`)}
      ${kpi('待优化缺口任务', `<span style="color:var(--warn)">${k.gap_tasks_count}</span>`, `已生成建议 ${k.advice_generated_count} 条`)}
    </div>

    <div class="grid2">
      <div class="card"><h3>平台 × 日期 提及率趋势</h3>${renderTrendSvg(g.trends, g.platforms)}</div>
      <div class="card"><h3>情感分布与意图类型表现</h3>
        ${sentBar}
        <table style="margin-top:10px"><tr><th>意图类型</th><th>有效/应有</th><th>提及率</th><th>推荐率</th><th>提及→推荐</th><th>正面占比</th></tr>
        ${g.by_intent_type.map((r) => `<tr><td><b>${esc(r.intent_type)}</b></td><td>${r.valid}/${r.expected}</td><td>${pct(r.mention_rate)}</td><td>${pct(r.recommend_rate)}</td><td>${pct(r.recommend_conversion)}</td><td>${pct(r.positive_rate)}</td></tr>`).join('')}</table>
      </div>
    </div>

    <div class="grid2">
      <div class="card"><h3>引用来源域名分布（Citation Domains）</h3>
        <table><tr><th>域名</th><th>类型</th><th>引用次数</th><th>占比</th></tr>
        ${g.citation_domains.map((d) => `<tr><td class="mono">${esc(d.domain)}</td>
          <td>${d.is_official ? `<span class="badge b-ok">官网 · ${esc(d.brand_name)}</span>` : '<span class="badge b-warn">第三方评测/媒体</span>'}</td>
          <td>${d.count}</td><td><div class="row"><div class="bar"><i style="width:${(d.share || 0) * 100}%"></i></div>${pct(d.share)}</div></td></tr>`).join('') || '<tr><td colspan="4" class="muted">暂无引用数据</td></tr>'}</table>
      </div>
      <div class="card"><h3>竞品同框与对比信号</h3>
        <div class="muted" style="margin-bottom:6px">从原始回答中严格按子串抽取同框竞品（防幻觉），同时识别 AI 回答中的多方对比信号。</div>
        <div style="margin-bottom:10px"><b>同框点名竞品（competitors_mentioned）：</b>
          ${g.competitive.co_mentioned_competitors.length ? g.competitive.co_mentioned_competitors.map((c) => `<span class="badge b-info">${esc(c.name)} × ${c.count}</span>`).join(' ') : '<span class="muted">当前模拟数据回答未点名其他第三方品牌名（已在解析器支持 Live/Mock 抽取与原文校验）</span>'}
        </div>
        <table><tr><th>回答对比信号</th><th>出现次数</th><th>占有效回答</th></tr>
        ${g.competitive.comparison_signals.map((s) => `<tr><td>${esc(s.signal)}</td><td>${s.count}</td><td>${pct(s.rate)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">无</td></tr>'}</table>
      </div>
    </div>

    <div class="card"><h3>跨品牌声量份额（SOV）与平台竞品矩阵</h3>
      <table><tr><th>品牌</th><th>声量份额 SOV</th><th>总提及率</th><th>总推荐率</th><th>官网引用占比</th>${platHeads}</tr>
      ${g.brand_sov.map((b) => `<tr><td><b>${esc(b.brand_name)}</b></td><td><b>${pct(b.sov)}</b> <span class="muted">(${b.mentions}次)</span></td>
        <td>${pct(b.mention_rate)}</td><td>${pct(b.recommend_rate)}</td><td>${pct(b.official_citation_rate)}</td>
        ${g.platforms.map((p) => `<td>${pct(b.platforms[p]?.mention_rate)} / ${pct(b.platforms[p]?.recommend_rate)}</td>`).join('')}</tr>`).join('')}</table>
    </div>

    <div class="card"><h3>GEO 优化建议工作区（未提及 / 未推荐 / 有风险提示）</h3>
      <div class="muted" style="margin-bottom:8px">点击「生成建议」调用后端 API（支持 Mock/Live）基于问题、回答原文与官方卖点生成可落地 GEO 建议并持久化。</div>
      <table><tr><th>优先级</th><th>任务</th><th>意图</th><th>缺口类型</th><th>问题</th><th>操作</th></tr>
      ${g.gap_tasks.map((t) => `<tr>
        <td><span class="badge ${t.priority === 'high' ? 'b-bad' : 'b-warn'}">${t.priority === 'high' ? '高' : '中'}</span></td>
        <td class="mono"><a href="#" data-open="${esc(t.task_key)}">${esc(t.task_key)}</a><div class="muted">${esc(t.asset_name)}</div></td>
        <td><span class="badge">${esc(t.intent_type)}</span></td>
        <td><span class="badge ${t.mentioned ? 'b-warn' : 'b-bad'}">${esc(t.gap_type)}</span></td>
        <td>${esc(t.question)}${t.latest_advice ? renderAdviceCard(t.latest_advice) : ''}</td>
        <td style="white-space:nowrap"><button data-adv="${esc(t.task_key)}">${t.latest_advice ? '重新生成' : '生成建议'}</button></td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">当前筛选范围内暂无缺口任务</td></tr>'}</table>
    </div>`;

  document.querySelectorAll('#tab-geo [data-open]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); openTask(a.dataset.open); }));
  document.querySelectorAll('#tab-geo [data-adv]').forEach((btn) => (btn.onclick = async () => {
    btn.disabled = true; btn.textContent = '生成中…';
    try {
      await api('POST', `/tasks/${encodeURIComponent(btn.dataset.adv)}/geo-advice`, {});
      toast('GEO 优化建议已生成并持久化');
      await renderGeo();
    } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '生成建议'; }
  }));
}

/* ---------------- 路由 ---------------- */
async function renderTab(silent) {
  if (!meta?.counts.expected_tasks) return;
  try {
    if (tab === 'overview') await renderOverview();
    else if (tab === 'geo') await renderGeo();
    else if (tab === 'tasks') await renderTasks();
    else await renderAudit(!!silent);
  } catch (e) { if (!silent) toast(e.message, true); }
}
async function refresh() { if (await loadMeta()) await renderTab(); }

document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => {
  tab = b.dataset.tab;
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + tab));
  $('#filters').classList.toggle('hidden', tab === 'audit' || !meta?.counts.expected_tasks);
  renderTab();
}));
$('#btnImport').onclick = () => importSeed(false);
$('#btnReset').onclick = () => importSeed(true);
$('#dClose').onclick = () => { $('#drawer').classList.add('hidden'); currentTask = null; };
for (const [id, k] of [['fBrand', 'brand_id'], ['fAsset', 'asset_id'], ['fPlatform', 'platform'], ['fDate', 'business_date']])
  $('#' + id).onchange = (e) => { F[k] = e.target.value; if (k === 'brand_id') { F.asset_id = ''; buildFilters(); } renderTab(); };
$('#fClear').onclick = () => { Object.keys(F).forEach((k) => (F[k] = '')); buildFilters(); renderTab(); };
for (const id of ['fStatus', 'fFlag']) $('#' + id).onchange = () => renderTab();
$('#fQ').oninput = () => { clearTimeout($('#fQ')._t); $('#fQ')._t = setTimeout(renderTab, 250); };

refresh();

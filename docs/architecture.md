# 设计说明（≤2 页）

## 1. 架构

```mermaid
flowchart LR
  subgraph Collect[Connector / Collector]
    C1[Connector 配置\n平台·限流·离线夹具] --> C2[Collector 回放/补采]
  end
  C2 -->|collection_records| DB[(SQLite → PostgreSQL)]
  UI[Web 工作台] -->|REST /api/v1| API[API 层]
  API --> DAL[Data Access / logic.js\n状态推导·校验·统计]
  DAL --> DB
  API -->|submit| RUN[Runner\nattempt 状态机 queued→running→completed/failed]
  RUN --> AN[Analyzer\nMock / Live LLM]
  AN --> RUN
  RUN --> DB
  API --> AUD[Audit\n应有任务 vs 有效结果\n10 类异常 + 快照核对]
  AUD --> DAL
```
数据流：`expected_tasks`（应有）⟕ `task_attempts`（执行）⟕ `collection_records`（采集）⟕ `analysis_results`（分析）；有效性由校验器给出，异常是这些表之间“缺口/冲突”的投影。

## 2. 扩展到每天 10 万逻辑任务
10 万/天 ≈ 1.2 QPS 均值（峰值按 10× 也仅 ~12 QPS），瓶颈是**外部平台限流与 LLM 延迟**而非自身吞吐。
- **Connector/Collector**：按平台拆独立 Worker 池，令牌桶按 `rate_limit_per_minute` 限流，指数退避 + 重试上限，429 归类为可重试错误码；采集与分析解耦，原始回答先落库（可重放、可重新分析）。
- **队列/Runner**：单机内存任务 → Redis 队列（RQ/Celery）或 SQS；幂等键 `task_key`+`attempt_no`；visibility timeout 取代“30 分钟卡住”轮询；死信队列承接多次失败。LLM 调用单独并发池并设预算。
- **数据库**：SQLite → PostgreSQL；`analysis_results/task_attempts` 按 `business_date` 月/日分区；索引 `(tenant_id, business_date, platform)`、`(task_key)`；大字段 `raw_answer` 可转对象存储，库里存指针+摘要。
- **前端查询**：总览读预聚合表（每次任务终态变更时增量更新 `metric_snapshots`，并由巡检对账），明细分页/游标；避免每次全表聚合。
- **避免过度设计**：不上 K8s/Kubeflow、不用 Elasticsearch 做主存储、不拆微服务、不做分布式事务；模块化单体 + PG + Redis 足够到 10×。

## 3. 认证 / 授权 / 多租户 / 版本
- **认证**：网关或中间件统一校验 JWT（用户）/ API Key（服务），解析出 `tenant_id, user_id, roles`；本 Demo 以 `API_TOKEN` + `X-API-Key` 演示统一入口。
- **接口级授权（RBAC）**：`viewer` 读；`operator` 可 reanalyze/recover/audit；`admin` 可 import/reset/配置连接器。在路由层声明所需 scope。
- **多租户隔离**：所有业务表带 `tenant_id`（资产已有）；数据访问层强制注入 `WHERE tenant_id = :ctx`，PostgreSQL 再加 RLS 兜底；缓存键、队列消息、日志都带租户；task_key 在租户内唯一（生产建议 `tenant_id` 参与唯一键）。
- **版本兼容**：URL 前缀 `/api/v1`；只增不删字段，破坏性变更走 `/v2`，旧版本带 `Deprecation`/`Sunset` 头并并行运行一个周期。
- **示例**
```
POST /api/v1/tasks/P001%7CChatGPT%7C2026-10-10/recover
Authorization: Bearer <jwt>     Idempotency-Key: 7f3c…
{ "mode": "mock" }
→ 200 { "plan":"recollect", "attempt_id":"ATT-P001-ChatGPT-2026-10-10-01", "state":"queued",
        "before": { "status":"anomaly", "valid":false, "flags":["missing_task"] } }
→ 409 { "error":"conflict", "message":"任务已有进行中的执行…", "attempt_id":"…" }   // 重复点击
```

## 4. T+2 12:00 前的完整性核对、错误统计发现与补偿
调度：T+2 09:00 / 11:00 各跑一次巡检（留出补偿窗口），未达标则告警。
```sql
-- 以应有集合为左表，找出没有“有效结果”的业务键
SELECT t.task_key, t.analysis_due_at,
  CASE WHEN a.cnt IS NULL THEN 'missing_task'
       WHEN c.cap IS NULL AND a.last_state='collection_failed' THEN 'collection_failed'
       WHEN a.last_state='analysis_failed' THEN 'analysis_failed'
       WHEN a.last_state IN('queued','running') AND a.last_ts < now()-interval '30 min' THEN 'stale'
       WHEN r.result_id IS NULL THEN 'completed_without_result'
       WHEN r.validation_status<>'valid' THEN 'invalid_evidence_or_citation' END AS anomaly
FROM expected_tasks t
LEFT JOIN (SELECT task_key, count(*) cnt, max(attempt_no) last_no, ... ) a USING(task_key)
LEFT JOIN LATERAL (SELECT 1 cap FROM collection_records c WHERE c.task_key=t.task_key AND c.payload_valid LIMIT 1) c ON true
LEFT JOIN LATERAL (SELECT * FROM analysis_results r WHERE r.task_key=t.task_key AND r.validation_status='valid'
                   ORDER BY result_version DESC LIMIT 1) r ON true
WHERE t.business_date = :T AND r.result_id IS NULL;           -- 缺口

-- 重复投递： SELECT task_key FROM task_attempts WHERE state IN('completed','queued','running') GROUP BY 1 HAVING count(*)>1;
-- 聚合错误： 用明细重算 count(valid)/mention_rate 与 metric_snapshots 逐行比对，差异即 aggregate_inconsistency
```
**补偿**：缺口按类型路由 → 无采集：补采 + 解析；有采集：重新解析；重复：折叠；快照：由明细重建。
**幂等**：① 业务键 `task_key` 为任务主键，补偿只针对键；② `UNIQUE(task_key, attempt_no)`、`UNIQUE(task_key, result_version)` 防并发双写；③ 同键在飞任务检查（事务内）→ 重复提交 409；④ 结果写入追加新版本，“活动结果=最新有效版本”，重放不改历史；⑤ 重建快照是纯函数式覆盖（同输入同输出）；⑥ 补偿全程写 `repair_log`（前/后状态）可审计、可回滚判断。

## 5. AI 工具参与与人工检查
AI 助手参与需求拆解、代码与文档初稿。人工/脚本检查：独立脚本对种子数据重算异常数并与巡检结果对账；Mock 解析以补采夹具真值验证（43/43）；校验“证据必须是原文子串、引用必须等于采集源”防止模型编造；边界用例（重复点击 409、失败保留、重复导入幂等）由 `scripts/smoke.mjs` 覆盖。

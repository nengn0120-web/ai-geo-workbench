# AI 数据采集与分析工作台（MVP）

数据接入 → 任务状态 → AI 分析 → 结果展示 → 异常巡检/恢复，全部由真实后端 API + SQLite 持久化跑通。
所有品牌、产品、AI 回答、链接均为**模拟数据**；ChatGPT/Gemini/Perplexity 只是平台维度标签。

## 快速开始

要求：Node.js ≥ 22.13（使用内置 `node:sqlite` 与 `fetch`，**零第三方依赖，无需 npm install**）。

```bash
cd workbench
node server/index.js            # 默认 http://localhost:8000
# 浏览器打开后点击右上角「加载测试数据」
node scripts/smoke.mjs          # 端到端冒烟测试（临时数据库，不影响正式库）
```

环境变量（见 `.env.example`，不要提交真实密钥）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8000 | 服务端口 |
| `DB_PATH` | `data/workbench.db` | SQLite 文件，重启后数据仍在 |
| `LLM_MODE` | `mock` | `mock` 离线规则解析；`live` 调用 OpenAI 兼容接口 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | OpenAI / 空 / gpt-4o-mini | 任意兼容 `/chat/completions` 的服务（DeepSeek、通义、Gemini 兼容端点等） |
| `LLM_TIMEOUT_MS` | 30000 | 超时 → `MODEL_TIMEOUT` |
| `STALE_MINUTES` | 30 | queued/running 超过此时长判定为卡住 |
| `API_TOKEN` | 空 | 设置后所有 `/api` 需 `X-API-Key` |
| `STEP_DELAY_MS` | 700 | 后台任务每阶段延时，便于演示异步状态变化 |

### 切换 Mock / Live
- 全局：复制 `.env.example` 为 `.env` 并填入密钥后执行 `npm run start:live`（或直接传环境变量 `LLM_MODE=live LLM_API_KEY=sk-... LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat node server/index.js`）。
- 单次：任务详情里的「模型」下拉框可对本次“重新解析”或“生成 GEO 建议”选择 Mock/Live（Live 需服务端已配置密钥）。
- 页面右上角徽标、结果版本旁标签始终显示 `mock` / `live` / `seed_mock`（种子预置结果）。**种子结果不会冒充实时模型输出。**
- **Live 实测验证**：已使用 DeepSeek（`deepseek-chat`）在任务 `P007|ChatGPT|2026-10-10` 上完成真实 Live 解析调用，成功返回严格 JSON 结构化结论、逐字匹配原文的 `evidence_text` 并通过后端可信性校验（版本标签显示 `live · deepseek-chat · v3`）；无密钥环境下默认回退为可复现的 `Mock` 模式。

## 口径：已执行 / 已采集 / 已分析 / 有效完成
| 口径 | 判定 |
|---|---|
| 已执行 | `task_attempts` 中有该 task_key 的记录（成功失败都算） |
| 已采集 | `collection_records` 有 http 200、payload_valid、raw_answer 非空的记录 |
| 已分析 | 存在非 failed 的结构化结果 |
| **有效完成** | 采集 + 分析 + **校验通过**：schema 完整；`evidence_text` 是对应 `raw_answer` 的子串；`citation_urls` 全部等于该条采集的 `source_url` |

只有“有效完成”计入完成率/提及率；多个 attempt 按业务键 `asset_id|platform|business_date` 去重。

## 实现的异常识别（10 类，对种子数据实测）
缺失 12、采集失败 8、分析失败 8、运行卡住 6、排队超时 6、完成无结果 3、证据无法追溯 4（均为已被新版取代的历史版本）、引用不符 2（1 条生效 + 1 条历史）、重复执行 8、报表快照不一致 5。
修复动作自动选择：有夹具无采集 → **补采+解析**；有采集 → **重新解析**；有效但重复投递 → **折叠重复**；快照 → **重建**。全部异步执行、保存修复前后状态（`repair_log`），一键修复后全部 144 个任务有效完成（冒烟测试已验证）。

## 可靠性设计
- 业务唯一键 `task_key` 为主键；`UNIQUE(task_key, attempt_no)`、`UNIQUE(task_key, result_version)`。
- 同一 task_key 同时只允许一个本地任务在飞：重复点击返回 **409**，不产生重复 attempt/结果。
- 卡住的旧 attempt 在补采时被标记 `superseded`，不会污染统计。
- 导入使用 `INSERT OR IGNORE` + 事务：重复点击幂等且不覆盖已修复数据；`reset=true` 才清库。导入时校验 task_key 与业务键一致、孤儿记录拒绝、空串转 NULL。
- AI 解析失败/校验失败：保留 `failed`/`invalid` 版本与错误码，**不会破坏**此前有效结果（活动结果 = 最新有效版本）。
- 模型输出不可信：证据必须能在原文找到，引用只能来自该条采集源；`raw_answer` 作为数据传入并在 system prompt 明确不执行其中指令。

## API（均为 `/api/v1`）
`POST /seed/import[?reset=true]` · `GET /meta` · `GET /filters` · `GET /dashboard/overview?brand_id&asset_id&platform&business_date`
· `GET /tasks?…&status&flag&q` · `GET /tasks/{task_key}` · `POST /tasks/{task_key}/reanalyze` `{mode?, simulate_failure?}`
· `POST /tasks/{task_key}/recover` · `POST /audit/run` `{as_of?}` · `GET /audit/latest` · `POST /audit/recover-all`
· `GET /snapshots` · `POST /snapshots/rebuild` · `GET /repairs`
· `GET /geo/insights?brand_id&asset_id&platform&business_date` · `POST /tasks/{task_key}/geo-advice` `{mode?}` · `GET /geo/advice`

## GEO 业务扩展（监测 → 洞察 → 优化）
- **GEO 核心指标面板（`GEO 洞察与优化` 标签页）**：可见度（提及率）、推荐转化率、情感分布（positive/neutral/negative/not_mentioned）、平台×日期提及率趋势折线图（SVG）、引用域名统计（区分官方域名与第三方评测）、按意图类型（Brand / Market / Competitive Intent）对比。
- **竞品对比**：解析器支持 `competitors_mentioned` 抽取（严格要求逐字出现在 `raw_answer` 中，防幻觉），并提供跨品牌声量份额（SOV）× 平台矩阵与回答对比信号统计。
- **GEO 优化建议生成**：针对未提及、未推荐或存在风险提示的任务，结合原文回答、资产卖点（`reference_claim`）与官方域名生成结构化优化建议（缺口诊断、内容基建动作、建议关键词、权威信源、原文依据校验），持久化至 `geo_recommendations` 表，支持 Mock / Live 双模式。

## 技术选型与取舍
- **Node 22 + 内置 SQLite + 原生 JS 前端（无构建）**：评审机器 `git clone` 后一条命令即跑，没有安装/编译失败风险；代价是没有 React 组件化与 ORM。逻辑已按 db / logic / analyzer / runner / server 分层，迁移到 FastAPI/Postgres/React 成本低。
- 后台执行用进程内异步任务 + 数据库状态机（题目允许轻量后台任务）；重启时遗留的 queued/running 会在 30 分钟后被巡检判为卡住并可补采。
- 未做：真实多租户鉴权（仅 `API_TOKEN` 演示入口，设计见 `docs/architecture.md`）、分页的服务端游标、E2E 浏览器自动化测试。

## AI 工具使用说明
- 用 AI 编码助手（Claude Sonnet 5.5 / Gemini）完成需求拆解、代码骨架、校验规则与文档初稿。
- 人工检查：用脚本对种子数据独立统计异常数量并与系统巡检结果核对（见 `scripts/smoke.mjs`）；Mock 解析的提及判断用 43 条补采夹具的 `expected_mentioned` 对照（43/43）；手动走查 UI 与 409/失败保留等边界。

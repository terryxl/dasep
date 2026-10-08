# dasep-telemetry

> **统一观测**
>
> - 职责分层：L6 观测　目录 `dasep-plugins/observability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 34 行、§4 第 34 项、§6 依赖图

## 职责

全系统唯一的"跑得怎么样"数据出口。硬约束：内容零载荷

## 功能清单

- 统一事件入口 emit()：所有插件统一上报口
- ★ 全链路追踪（Trace）：以"一次会话"为根 span，逐轮次展开，聚合总耗时、每轮耗时、模型、Token（入/出/缓存命中）、工具调用次数与耗时、错误数、模型切换次数、降级事件
- ★ 内容零载荷（硬约束）：遥测事件只含元数据（名称、耗时、大小、状态、错误码），绝不含 prompt 文本、工具入参/返回、切片内容；字段走白名单，非白名单一律丢弃
- 统一指标：调用次数、错误率、错误码分布、耗时 P50/P95/P99、队列深度、连接器健康、检索命中率与降级分布
- Token 计量：接收 model-router 上报，按 会话/用户/角色/部门/实例/Agent/Skill/模型 八维统计
- 聚合与时间窗口：分钟 / 小时 / 天 + 实时窗口
- 阈值告警：用量、配额占用率、错误率突增、实例离线、连接器熔断、磁盘水位、向量配额
- Exporter 机制：local-db / otlp / http-webhook（重试 + 退避 + 事件类型过滤 + 多目标）
- 查询与看板数据接口：用量 / 成本趋势、ROI
- 事件类型注册表：统一命名与 schema

## ★ 会话链路遥测上报（已落地）

把"一次完整对话的链路元数据"上报云端 SaaS，供管理员审计 / 观察。**这是本插件负责的上报链路**，
传输与 SDK 在 `dasep-remote-client`，DTO 与路径常量在 `dasep-common`。

### 采集源：DSH 官方的 `ctx.sessionTelemetry`（不改 DSH 源码）

DSH 自带可插拔会话遥测（`session-telemetry`，`SessionTelemetryBackend` 是给第三方实现的，
像 `credentials` 一样）。本插件实现 `SessionTelemetrySink` 并挂成 `ctx.sessionTelemetry`
（经 `ctx.provide`，cordis 同名覆盖语义），`emit()` 从 `session/event` 热路径同步收到
**ledger 记录**（镜像 session-log 事件，`body` 是事件 `data` 深拷贝）。

### 聚合口径（产品定稿，`src/service/collector.ts`）

| 要的字段 | 事件来源 |
|---|---|
| 会话 Id | `attributes['session.id']`（**与 DSH 本地存储一致**） |
| merchantId / departmentId / userId | `ctx.dasepHttp.identity()`（云端 scope 一致） |
| 会话起止 | 首末 ledger 事件 `time` |
| 会话启动延迟 `sessionStartupMs` | 首个 `request/header` − 会话首个事件（近似"启动/配置耗时"；壳层 create/selectModel 打点留后续） |
| provider / model | `request/header.header.config`（LlmCallConfig） |
| 每次模型请求（step） | `step/start` → `step/end`（耗时）；`assistant/message.usage`（token）、`interrupted` |
| token（step/turn） | `assistant/message.usage` 的 **camelCase** `TokenUsage`：`inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`/`cacheWriteTokens`/`reasoningTokens` |
| **turn 级明细** | `turn/start` / `turn/end`（权威 `reason`：completed/interrupted/…）→ `turns[]`（整轮耗时、step 数、tool 数、token 汇总、结束原因） |
| tool call | `tool/call`（name）+ `tool/result`（`message.source.callId` 关联，`isError`） |
| skills / connectors 聚合 | `user/message.source`（非 prompt 注入来源）/ `tool/call.name` 去重 |
| 成本估算 `costCents` | `price_table` 单价（model → 每 1M token USD）→ costCents；缺单价表不算 |

**不记录对话正文**（硬约束）：`user/message`（用户问）、`assistant/message.message`（模型回复）
都不进 DTO；`assistant/message` 只取 `usage`。**tool call**：成功只记 `name`+耗时、`error` 为空；
失败记 `error.reason/name`。无 traceId（DSH 无原生 trace，不引入）。

### 上报（含防崩溃快照 / 窗口聚合 / 多目标）

- **会话结束**（ops `shutdown` 标记 / 插件卸载）→ `collector.flushSession` 组装**最终包**
  `ConversationTelemetryDto`（含 `turns`）→ 上报；
- **定期 partial 快照**（`snapshot_interval_seconds`，默认 60s）：在途会话按间隔生成
  `partial: true` 快照上传——长会话中途崩溃最多丢一个间隔的数据；
- **窗口聚合**（`aggregation_windows` 最短窗口，默认 minute）：最终包按窗口累加出
  `TelemetryWindowAggregateDto`（会话数 / 请求数 / 错误率 / token 汇总 / 成本）→
  `uploadWindowAggregate`（可选；实现方未提供时仅本地统计）；
- **错误率告警**：窗口 `errorRate` 超 `alert_error_rate_ratio`（默认 0.1）→ `logger.warn`；
- **多目标** `export_targets`：`cloud`（`ctx.dasepTelemetrySdk.uploadConversation`，POST
  `/api/v1/telemetry/conversation`，**免 MAC 签名**——遥测上报安全级别低，见
  `request-mac.ts EXEMPT_API_PARTS`；仍带 scope + Bearer）+ `local`（本地 JSONL 落盘
  `~/.dasep/logs/telemetry/<dateKey>/<sessionId>-<startedAt>.json`，按
  `local_retention_days` 清理过期目录）。默认 cloud；
- **白名单过滤** `allowed_fields`：**仅当显式配置且非空时启用**（按 key 递归保留，白名单外丢弃；
  默认 `[]` 不过滤——旧默认值会把核心字段砍光，属设计缺陷已修正）；
- 本地单机 / 未登录时无上报目标，只释放状态不报错。

### 实现文件

- `src/service/collector.ts` —— `ConversationCollector`：事件分派 + 按会话聚合（纯逻辑，可单测）；
  turn 级（`turn/start`+`turn/end` reason）、camelCase usage、`firstRequestAt`→`sessionStartupMs`、
  `price_table`→`costCents`。
- `src/sections/sink.ts` —— `installTelemetrySink`：装配（`provide sessionTelemetry`）+
  定期快照定时器（`ctx.dasepTimer.interval` 优先，setInterval 兜底）+ 窗口聚合 + 多目标上报 +
  本地保留清理 + 错误率告警 + 白名单过滤。
- `src/index.ts` —— 装配入口骨架（onStart/onStop）。

## 数据所有权

telemetry_event、metric_agg（类别 C；上报汇总为 A）

## 依赖

硬依赖：dasep-store-sql（可选）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做计费结算（成本只做**估算**：`price_table` 单价表按 model 配，缺省不算）
- 不保存任何业务内容
- 不保存凭证明文
- 不被 notify 反向依赖（告警走事件）
- 不做合规留痕（→ audit）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

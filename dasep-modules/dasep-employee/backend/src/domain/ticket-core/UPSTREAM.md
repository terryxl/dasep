# ticket-core（吸附自 dsh-superagent-prototype）

本目录是**上游原样吸附**的纯领域层，用于「工单驱动调度」的模型验证与后续落地。
除本文件外，**不得改动任何 .ts**——升级路径是整目录替换，改动会破坏 diff 能力。

## 来源

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/deepseek-ai/dsh-superagent-prototype |
| commit | `6337fc823ce20251c8de8085948165c81aaa701e`（2026-10-31T12:05:39Z） |
| 目录 | `src/core/` 全部 15 个文件 |
| 协议 | MIT |
| 改动 | **零**。`./model.ts` 形式的相对导入无需修改 |

## 为什么能零改动直接编

`tsconfig.base.json` 已开启：

- `allowImportingTsExtensions: true` —— 上游写的 `from './model.ts'` 是合法写法
- `rewriteRelativeImportExtensions: true` —— tsc emit 时自动改写成 `.js`，产物是 Node 原生 ESM

两者正是上游的编码风格，因此无需 sed 改扩展名。

## 边界（不要扩进来）

| 上游目录 | 为什么不吸 |
|---|---|
| `src/sources/` | GitHub Issue / 飞书消息的专属解析，业务系统不适用 |
| `src/app/` | 直接绑定 DSH Session，DASEP 有自己的装配层 |
| `src/infra/` | git / lark CLI 的 I/O 实现 |
| `src/policy.ts` | 依赖 `zod@4`（DASEP 不用 zod）；Policy 由 DASEP 的 permission-matrix 实现 |

`src/core` 自身不 import 上述任何目录，也不做 I/O，可直接被 tsc 编入 `dist/domain/ticket-core`。

## 升级流程

1. 拉取新 commit 的 `src/core/*.ts` 覆盖本目录（保留本 README）
2. `pnpm --filter dasep-employee-backend build`（或模块的 tsc 命令）
3. `node --experimental-strip-types --test tests/ticket-core.test.ts` —— 契约测试红则先读 diff

## 与 DASEP 现存概念的对应

| 上游 | DASEP |
|---|---|
| `Trigger` | 外部事件（MES 告警 / IM 消息 / Webhook）的标准形态 |
| `Ticket` | 新的一等公民；**不是** `dasep_task` 的替代品，先双跑 |
| `Mandate` | 工单级不可变授权快照；与 `permission-matrix.json` + `dasep_approval_task` **叠加**，不替换 |
| `Assignment` | 一次派工 = 一个员工会话（`session_key` 计划扩成 `taskId:assignmentSeq`） |
| `Report` | 挂在 `Assignment` 上（**一 Ticket 多 Assignment → 多 Report**），原料来自现有 `progress()` |
| `Attention` | 挂在 `Ticket` 上，出口走现有 IM outbox / 审批中心 |
| `Subscription` | 不是独立表：`Thread.subscriptions` + `Ticket.follows` 双向 |
| `ticketStage()` | 前端状态机真源（聚合 latestAssignment + Report + Attention），不要自己写分支 |

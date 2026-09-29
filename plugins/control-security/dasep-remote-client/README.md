# dasep-remote-client

> **远端管控面客户端**
>
> - 职责分层：L1 管控与安全　目录 `plugins/control-security/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 6 行、§4 第 6 项、§6 依赖图

## 职责

control-plane 的一种远程实现。它是"连管控面的管道"，不是管控面本体，也不是 local-manager 的二选一

## 功能清单

- 长连接（WebSocket / HTTP 轮询）+ 断线指数退避
- 实例凭证托管：instanceId/secret 交 dasep-vault 加密落盘，云端不存明文
- 接收远程指令：策略更新、资产安装、插件启停、模型配置变更 → 发 dasep/remote/command 事件，由 dasepFacade 消费并执行
- 上报：实例/插件状态、遥测汇总、操作与审计日志（受租户开关控制）、Token 计量、版本号
- 令牌刷新：访问 + 刷新令牌轮换
- 上线广播：发 dasep/remote/online，让早挂载插件补跑初始化（消除挂载顺序依赖）
- 冲突策略：云端 vs 本地修改的覆盖规则（A 类数据本地不得留无主增量，DB-1）
- 安全：传输加密、指令签名校验、重放防护

## 云端模型配置 SDK（已落地）

`dasep-model-router` 需要的「取租户 DEK + 取三类模型配置包」两个**独立远程 API**，
其 `DasepModelConfigSdk` 实现就放这里（= `modelKeys` 域远程实现的客户端形状）：

- `src/model-keys-sdk.ts` —— `ModelKeysSdk implements DasepModelConfigSdk`：
  基于 `DasepHttpClient` 发请求，**自动带请求 MAC 摘要**（路径不含 `/vector/` 免签段，
  见 `dasep-common/http/request-mac.ts`）——除登录与向量外的调用一律加密。
  取 DEK 失败原样上抛（CRYPTO §6：不静默回落），长度非 32 字节判报文损坏。
- `src/saas-config.ts` —— 读 `config/app.json` 的 `saas` 段（`baseUrl` / `requestTimeoutMs`，
  经 `dasep-storage` 的 `resolveConfigDir()`；协议端点路径在 `dasep-common/constants/api-paths.ts`）。
- `src/index.ts` —— `installModelSdk(ctx)`：`saas.baseUrl` 非空且已有 HTTP 客户端时装配
  `ModelKeysSdk` 并注入 `ctx.dasepModelSdk`；否则跳过（本地单机）。

装配后，桌面版在重启/登录处调 `dasep-model-router` 的 `refreshModelConfig(ctx)` 即可
**主动拉取**（不做服务端推送），链路：取 DEK → 取 bundle → 解密 → 装配内存登记表 →
LLM 投影写 DSH settings。

## 云端对话链路遥测 SDK（已落地）

`dasep-telemetry` 采集聚合对话链路元数据后，经本插件上报云端：

- `src/telemetry-sdk.ts` —— `TelemetrySdk implements DasepTelemetrySdk`：基于 `DasepHttpClient`
  POST `/api/v1/telemetry/conversation`，带租户 scope + Bearer；**免 MAC 签名**（安全级别低，
  链路元数据、无可篡改业务动作，见 `request-mac.ts EXEMPT_API_PARTS`——与模型配置 SDK 须加密刻意不同）。
- `src/index.ts` —— `installTelemetrySdk(ctx)`：`saas.baseUrl` 非空且有 HTTP 客户端时装配并注入
  `ctx.dasepTelemetrySdk`（与 `installModelSdk` 同条件，本地单机跳过）。

上报内容是**链路元数据，无对话正文**：会话 Id / userId / merchantId / departmentId / 起止时间 /
每次模型请求（provider、model、token、耗时、interrupted）/ tool call（成功空、失败记错误）/
skills·connectors 聚合。DTO 与路径常量在 `dasep-common`（`dtos/telemetry.dto.ts`、
`constants/api-paths.ts`）。

## 云端授权清单 SDK（已落地）

登录 / 打开系统时，`dasep-rbac` 的 `refreshAuthorizations` 经本插件的
`AuthorizationSdk` 拉取**当前用户全部授权资产**（skill / connector / prompt / agent-pack）：

- `src/authorization-sdk.ts` —— `AuthorizationSdk implements DasepAuthorizationSdk`：
  基于 `DasepHttpClient` GET `/api/v1/authorization/assets`，**自动带请求 MAC 加密签名**
  （路径不含 `/vector/`、`/telemetry/` 免签段）+ 租户 scope 头（`x-dasep-merchant-id` /
  `x-dasep-department-id`）+ Bearer；userId 走 MAC 身份 + DTO body。**授权清单须加密**，
  与遥测免签刻意不同。
- `src/index.ts` —— `installAuthorizationSdk(ctx)`：`saas.baseUrl` 非空且有 HTTP 客户端时
  装配并注入 `ctx.dasepAuthorizationSdk`（与 `installModelSdk` 同条件，本地单机跳过）。

拉取结果由 `dasep-rbac` 装配进内存（`ctx.dasepSecrets` 的 `dasep.authorizedAssets`）并落本地
快照（`dasep-storage` 的 `AuthorizationSnapshotStore`，离线兜底）。DTO / 路径常量在
`dasep-common`（`dtos/authorization.dto.ts`、`types/authorization.types.ts`、
`constants/api-paths.ts`）。

## 数据所有权

无独立业务表（凭证入 vault_secret）

## 依赖

硬依赖：dasep-vault、dasep-installation（不依赖 dasep-manager，指令经事件下发，见 2.2 D-2）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不中转任何数据面流量（L-1）
- 不存原始文档
- 不做策略语义（只搬运，语义归 control-plane）
- 不做支付结算
- 不做配额判定

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

# dasep-model-router

> **模型路由与密钥托管**
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 16 行、§4 第 16 项、§6 依赖图

## 职责

客户端的模型配置路由层。只做"选哪个模型、用哪个 Key、够不够量"，绝不代理流量

## 功能清单

- 三类模型统一纳管：LLM / Embedding / Rerank，各自独立 provider 与端点
- **★ 双源密钥合并（核心）**
  - 云端托管 Key（管理员统一配置，密文下发，本地解密）
  - 本地自定义 Key（用户自行添加）
  - 两者并存、各带来源标记，用户自由选择使用哪一套（可设优先级 / 默认源，随时切换）
  - **★ 两类 Key 落点不同（设计定论，非实现细节）**
    - **LLM**：路由档案（`provider` / `baseURL` / `models[]` / `api` / `displayName` / `apiKeyEnv`）**合入 DSH settings** —— 非机密、落盘，重启后模型列表仍在。`apiKeyEnv` 存的是**标记串**（形如 `DASEP_CLOUD_LLM_<id>`）而非密钥，用来判定「这条是云端统管还是用户自配」
    - **Embedding / Rerank**：**完全不进 DSH**（DSH 全仓无此二类模型类型，见 [dsh-capability.zh.md §2.3](../../../docs/dasep/dsh-capability.zh.md)）
    - **三类模型的权威副本一律驻进程内存**（含明文 Key），进程退出即消失
  - **★ 调用时拦截注入**：LLM 调用前按标记串判定，命中则注入内存中的真 Key。**不写回 DSH 凭据存储** —— 写入即明文落进 `$DSH_HOME/.credentials.yaml`，且完全无必要（DSH 的 `apiKeyEnv` 本就是每请求解析，见 [dsh-capability.zh.md §2.3.1](../../../docs/dasep/dsh-capability.zh.md)）
- **★ 配置同步入口（主动拉取）**：桌面版**每次重启 / 登录后主动调接口**取最新三类模型配置（不做服务端推送），经 `refreshModelConfig(ctx, { fetchRegistry })` 应用——同步逻辑只有这一个入口，幂等且带 bundle 版本号
- 多基座 provider 注册：DeepSeek / 通义 / 豆包 / 本地推理（vLLM、Ollama）
- 模型路由：按 用户 / 角色 / Skill / Agent 角色包解析目标模型；资产不绑死基座，运行时可切
- 直连三方 API：无任何流量中转层（L-1）
- 配额预检：按 用户/角色/Skill 检查 Token 配额，交 dasep-entitlement 执行
- 用量上报：Token 用量报 dasep-telemetry（只转发，不统计）
- 密钥健康检查：连通性探测、失效提示、轮换提醒
- 出网纳管：模型 API 端点纳入 dasep-guardrail 出网白名单

## ★ 内存凭据桥（已落地，方案①）

把云端统管 Key 零落盘接进 DSH 的唯一通道 = **自建内存型 `CredentialProvider` 包住
`credentials-local`**（对应 [dsh-capability.zh.md §2.8.1「未决」](../../../docs/dasep/dsh-capability.zh.md)，已定为方案①）。
DSH 源码**一律不动**：只利用其预留的注入面（**DSH 官方 `credentials` 服务名** + `CredentialProvider` 抽象；我们自己的引用统一 `ctx.dasepCredentials`）。

### 核心机制

```
llm-pi-ai 每请求 resolve('DASEP_CLOUD_LLM_<id>')   ← apiKeyEnv 只存标记串，不存真 Key
        │
        ▼
MemoryFirstCredentialProvider（挂成 **DSH 官方 `ctx.credentials`**，包住 credentials-local；我们消费走 `ctx.dasepCredentials`）
   ├─ isCloudManagedRef 命中 → 内存层(IMemorySecretStore)取真 Key → {value, source:'dasep-memory'}
   └─ 否则（用户自配，如 DEEPSEEK_API_KEY）→ 委托 credentials-local
```

- **三类模型权威副本驻内存**：LLM / Embedding / Rerank 明文只在 `ctx.dasepModels`，进程退出即消失。
- **LLM 非机密路由档案**合入 DSH settings（`apiKeyEnv` 填 `cloudKeyMarker(modelId)` 标记串），重启后模型列表仍在。
- **内存层只读**：云端统管 ref 的 set/unset 一律拒绝；唯一写入口是 `syncFromRegistry(registry)`（随登记表重建）。
- **记录半（credential record）**原样透传委托——挂成 `credentials` 服务后不影响其它插件对记录的读写。
- **不写回 `$DSH_HOME/.credentials.yaml`**：写进去即明文落盘副本，且完全无必要（L-6）。

### 每请求注入（现取不缓存）

"拦截每次 LLM 请求并注入内存明文 Key"**不需要在 DSH 内部挂钩子**——利用 DSH 自身语义即可：
其 provider（`web-search-deepseek` 等）每次发请求前都调 `credentials.resolve(apiKeyEnv)`、
**不跨请求缓存**（vendored 源码 `packages/web/web-search-deepseek/src/index.ts`，且其注释明写
"prefer apiKeyEnv so no secret enters configuration files"）。

所以我们的拦截点 = `MemoryFirstCredentialProvider.resolve()`（已落地）：

```
LLM 每次请求 → credentials.resolve(apiKeyEnv)
   ├─ isCloudManagedRef 命中（apiKeyEnv 是标记串）→ 从内存层现取明文 Key → 本次请求即用
   └─ 否则（用户自配，如 DEEPSEEK_API_KEY）→ 委托 credentials-local（不拦）
```

- **现取不缓存**：每次 `resolve` 都读内存层当前值，不跨调用缓存——DSH「改了凭据下一次操作就生效」的语义。
- **云端配置更新后自动生效**：桌面版重拉配置 → `syncFromRegistry` 重建内存层 → **下一次请求即注入新明文**，无需重启、无需再动 DSH。
- **只拦"用我们的 LLM"**：云端统管模型 `apiKeyEnv` 只存标记串、无明文可读，必然命中内存层注入；用户自配模型走委托原逻辑，照常。
- 覆盖范围：走 DSH 官方 `ctx.credentials` 取 key 的 provider（DSH 中 `apiKeyEnv` 系；我们侧消费经桥统一读 `ctx.dasepCredentials`），即绝大多数；不经过 credentials 的个别 provider 不经桥——但云端模型无明文可读，天然不会掉进那种路径。

### 主动拉取（不做推送）

模型配置更新由桌面版**主动拉取**，不是服务端推送事件。取数装配（取 DEK → 取 bundle →
解密 → `createModelRegistry`）已实现为 `fetchRegistryFromSdk`，走两个**独立远程 API**
（契约 `DasepModelConfigSdk` 定义在 `dasep-common/src/types/model.types.ts`；wire 报文
DTO 在 `dasep-common/src/dtos/model-config.dto.ts`；实现 `ModelKeysSdk` 在
`dasep-remote-client`，基于 `DasepHttpClient` 自带 MAC 签名）：

```ts
// 桌面版入口：每次重启、登录后调用。
// remote-client 已注入 ctx.dasepModelSdk，refreshModelConfig 缺省即走 fetchRegistryFromSdk：
await refreshModelConfig(ctx)
// 等价显式写法：
await refreshModelConfig(ctx, { fetchRegistry: () => fetchRegistryFromSdk(ctx.dasepModelSdk!) })
```

`refreshModelConfig` → `applyModelConfig`：重同步 `ctx.dasepCredentials` 内存层 + 把 LLM 投影写进 DSH settings（`ctx.dasepSettings`，官方注册名 settings 经 service-bridge 桥接）。

**投影写入是对账，不是整段覆盖**（见 `utils/project.ts` 文件头）：云端下发的模型是权威副本，
每次拉取整组替换；云端本次**没下发**的云端条目**回收**（unset，避免下线的模型一直挂在配置面）；
两个命名空间里的**用户自配**条目（LLM 无云端标记的 route、Embedding/Rerank 的 `source:'local'`）
**一律保留**。对账需要读面（`ctx.dasepSettings.describe()`）；读面缺失时 LLM 侧退用**上一份登记表**
的 route 作回收依据，Embedding/Rerank 侧降级为整批 `update`。

### 实现文件

结构遵循插件源码组织规范（[plugin.zh.md §3.1.1](../../../docs/dasep/plugin.zh.md)）：`index.ts` 只做装配入口，契约与桥装配拆分到 `sections/`。

- `src/index.ts` —— `name` + `apply`：onStart 调 `installModelBridge`、onStop 调 disposer（装配入口，不写业务实现）
- `src/sections/config.ts` —— 契约：`ModelRouterConfig`
- `src/sections/bridge.ts` —— 内存凭据桥装配：`installModelCredentials` 先装一次 + `dasep/saas-online` 补跑 + 返回 disposer
- `src/service/credentials.ts` —— `MemoryFirstCredentialProvider`（引用半 + 记录半 + `syncFromRegistry`）。
- `src/utils/project.ts` —— 三类模型 → DSH settings 投影（`projectLlmRoutes` / `writeLlmProjection`、`projectDasepModels` / `writeDasepModels`）。写入按「保留本地 + 整组替换云端 + 回收下线云端」对账（需 `describe` 读面）。
- `src/sections/install.ts` —— 装配（`installModelCredentials`）+ 主动拉取入口（`refreshModelConfig` / `applyModelConfig`）+ 取数装配（`fetchRegistryFromSdk`）。

## 数据所有权

无（Key 归 dasep-vault；路由偏好归 app_config；**三类模型的权威副本驻进程内存**）

## 依赖

硬依赖：dasep-vault、dasep-rbac、dasep-entitlement、dasep-telemetry

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不中转推理流量
- 不自建流式封装
- 不自建异常包装（内核已有重试）
- 不做计费结算（只计量）
- **不落盘 Key 明文**（明文只在内存，见 [crypto.zh.md §6](../../../docs/dasep/crypto.zh.md)）
- **不把云端 Key 写进 DSH 凭据存储**（L-6）
- **不把 embedding/rerank 塞进 DSH**（DSH 无此二类模型类型）
- 不做重排逻辑（只提供 Rerank 模型）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

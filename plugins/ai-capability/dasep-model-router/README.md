# dasep-model-router

> **模型路由与密钥托管**
>
> - 职责分层：L3 AI 能力　目录 `plugins/ai-capability/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 16 行、§4 第 16 项、§6 依赖图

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
    - **Embedding / Rerank**：**完全不进 DSH**（DSH 全仓无此二类模型类型，见 [DSH-CAPABILITY.zh.md §2.3](../../../docs/dasep/DSH-CAPABILITY.zh.md)）
    - **三类模型的权威副本一律驻进程内存**（含明文 Key），进程退出即消失
  - **★ 调用时拦截注入**：LLM 调用前按标记串判定，命中则注入内存中的真 Key。**不写回 DSH 凭据存储** —— 写入即明文落进 `$DSH_HOME/.credentials.yaml`，且完全无必要（DSH 的 `apiKeyEnv` 本就是每请求解析，见 [DSH-CAPABILITY.zh.md §2.3.1](../../../docs/dasep/DSH-CAPABILITY.zh.md)）
- **★ 配置同步入口**：消费 dasep-local-manager 从管控面取回的**统一配置包**（事件 `dasep/model-config/updated`）——同步逻辑只有这一个入口，**幂等且带 bundle 版本号**
- 多基座 provider 注册：DeepSeek / 通义 / 豆包 / 本地推理（vLLM、Ollama）
- 模型路由：按 用户 / 角色 / Skill / Agent 角色包解析目标模型；资产不绑死基座，运行时可切
- 直连三方 API：无任何流量中转层（L-1）
- 配额预检：按 用户/角色/Skill 检查 Token 配额，交 dasep-entitlement 执行
- 用量上报：Token 用量报 dasep-telemetry（只转发，不统计）
- 密钥健康检查：连通性探测、失效提示、轮换提醒
- 出网纳管：模型 API 端点纳入 dasep-guardrail 出网白名单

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
- **不落盘 Key 明文**（明文只在内存，见 [CRYPTO.zh.md §6](../../../docs/dasep/CRYPTO.zh.md)）
- **不把云端 Key 写进 DSH 凭据存储**（L-6）
- **不把 embedding/rerank 塞进 DSH**（DSH 无此二类模型类型）
- 不做重排逻辑（只提供 Rerank 模型）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

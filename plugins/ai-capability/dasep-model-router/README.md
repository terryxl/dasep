# dasep-model-router

> **模型路由与密钥托管**
>
> - 职责分层：L3 AI 能力　目录 `plugins/ai-capability/`
> - 架构依据：[PLUGIN.zh.md](../../docs/dev/PLUGIN.zh.md) §2.6 第 16 行、§4 第 16 项、§6 依赖图

## 职责

客户端的模型配置路由层。只做"选哪个模型、用哪个 Key、够不够量"，绝不代理流量

## 功能清单

- 三类模型统一纳管：LLM / Embedding / Rerank，各自独立 provider 与端点
- **★ 双源密钥合并（核心）**
  - 云端托管 Key（管理员统一配置，密文下发，本地解密）
  - 本地自定义 Key（用户自行添加）
  - 两者并存写入同一凭据命名空间，每条带来源标记
  - 用户自由选择使用哪一套（可设优先级 / 默认源，随时切换）
  - 多基座 provider 注册：DeepSeek / 通义 / 豆包 / 本地推理（vLLM、Ollama）
  - 模型路由：按 用户 / 角色 / Skill / Agent 角色包解析目标模型；资产不绑死基座，运行时可切
  - 直连三方 API：无任何流量中转层（L-1）
  - 配额预检：按 用户/角色/Skill 检查 Token 配额，交 dasep-entitlement 执行
  - 用量上报：Token 用量报 dasep-telemetry（只转发，不统计）
  - 密钥健康检查：连通性探测、失效提示、轮换提醒
  - 出网纳管：模型 API 端点纳入 dasep-guardrail 出网白名单

## 数据所有权

无（Key 归 dasep-vault；路由偏好归 app_config）

## 依赖

硬依赖：dasep-vault、dasep-rbac、dasep-entitlement、dasep-telemetry

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不中转推理流量
- 不自建流式封装
- 不自建异常包装（内核已有重试）
- 不做计费结算（只计量）
- 不存 Key 明文
- 不做重排逻辑（只提供 Rerank 模型）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

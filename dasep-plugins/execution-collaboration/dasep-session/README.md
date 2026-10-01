# dasep-session

> **会话与 Agent 编排接入**
>
> - 职责分层：L4 执行与协同　目录 `dasep-plugins/execution-collaboration/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 21 行、§4 第 21 项、§6 依赖图

## 职责

会话是"用户 + 授权 + 资产 + 记忆 + 模型"的装配现场。本插件负责装配时机与顺序

## 功能清单

- 会话生命周期：创建、恢复、结束、fork、标题生成
- 上下文管理：窗口裁剪、压缩、挂载用户记忆（内容来自 preference）
- 会话隔离：按 用户 / 部门 / 租户 隔离，互不可见
- 三层前置校验：执行 dasep-rbac 白名单 + 角色权限 + 员工开关，不过则不注入资产
- 资产注入：按授权组装系统提示词（提示词包 + 角色包 + 知识库绑定 + 模型配置）
- 配额前置：新会话前调 dasep-entitlement
- Agent 绑定：会话 → Agent 实例、模型、Skill 集合
- 会话持久化：委托内核会话持久化；不存云端
- 记忆与提示注入：系统提示组装阶段落地

## 数据所有权

session_binding（类别 C）

## 依赖

硬依赖：dasep-rbac、dasep-asset-hub、dasep-rag-bridge、dasep-model-router、dasep-preference、dasep-entitlement

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做多渠道入站（→ dasep-channel）
- 不做检索实现（→ rag-bridge）
- 不存记忆内容（→ preference）
- 不存会话原文到云端
- 不做授权判定

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

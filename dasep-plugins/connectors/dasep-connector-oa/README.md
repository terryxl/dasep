# dasep-connector-oa

> **OA + IM 通道**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 30 行、§4 第 30 项、§6 依赖图

## 职责

两条通道合一：组织架构数据源（供 rbac / 本地 org 域）+ IM 交互通道（供 notify / channel）

## 功能清单

- OA 审批：泛微、蓝凌 —— 发起审批、查询状态
- 组织架构：部门 / 人员 / 岗位查询，实现 OrgSourceProvider 契约并注册给 dasep-control-plane 本地实现（本地模式真实用户元数据的重要来源；注册式反向，不构成硬依赖，见 2.5 #14）
- 公文摘要：正文抽取 + 摘要（调 model-router）
- IM 通道：企微 / 钉钉 / 飞书 —— 发消息、收消息、卡片交互回调
- 注册式回答器：向 dasep-approval 注册"通过 IM 回审核结论"的能力（不建立反向依赖）
- 入站事件化：收到 IM / webhook 消息后调用 dasepChannel 服务交给 dasep-channel 统一收口（统一事件 dasep/channel/inbound 由 channel 发出）
- webhook 回调接收：平台回调入站（签名校验）

## 数据所有权

oa_mapping（渠道用户 ↔ DASEP 用户映射，类别 A）

## 依赖

硬依赖：dasep-connector-core

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不实现审批状态机（→ approval）
- 不做授权判定（→ rbac）
- 不存公文正文

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

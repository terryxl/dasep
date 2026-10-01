# dasep-connector-core

> **连接器公共引擎 ★**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 26 行、§4 第 26 项、§6 依赖图

## 职责

所有连接器的唯一公共机制层，也是"action 变成 Agent 工具"的唯一地点

## 功能清单

- 统一 HTTP 引擎：封装、超时、重试、指数退避、连接池
- 鉴权适配器：bearer / basic / apiKey header / query token / 自定义签名（HMAC、时间戳+nonce、body 摘要）
- 凭证获取：统一走 dasep-vault
- 限流熔断：QPS、并发、失败率熔断、半开探测、降级返回（防 Agent 循环打垮 ERP）
- 字段映射引擎：路径映射、枚举转换、类型转换、日期格式、单位换算
- 报文转换：厂商响应 → 统一模型；错误码 → 统一连接器错误
- 分页抽象：offset / cursor / page 统一为迭代器
- 遥测上报：每次调用报 dasep-telemetry（只发元数据）
- 实例注册中心：连接器实例注册 / 查询 / 启停
- ★ action → Tool 桥接：把每个 action 注册为 Agent 工具 —— 这是连接器生态能否成立的分水岭；只提供 service 而不暴露 tool，等于没有连接器
- 审核声明：每个 action 可声明 requiredPermissions 与建议审核动作，交 dasep-approval

## 数据所有权

connector_instance（类别 B：实例配置含私有 endpoint，属本机私有）

## 依赖

硬依赖：dasep-vault、dasep-rbac、dasep-entitlement、dasep-telemetry、dasep-approval（声明式）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不写厂商业务语义
- 不存业务数据（L-5）
- 不做授权判定（→ rbac）
- 不做工具白名单（→ skill-guard）
- 不做审核状态机

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

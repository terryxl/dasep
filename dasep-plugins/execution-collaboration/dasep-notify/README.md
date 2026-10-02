# dasep-notify

> **消息触达**
>
> - 职责分层：L4 执行与协同　目录 `dasep-plugins/execution-collaboration/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 24 行、§4 第 24 项、§6 依赖图

## 职责

全系统唯一的对外发声口。任何需要"告诉人"的事都发事件给它

## 功能清单

- 多通道触达：站内、邮件（dasep-connector-mail）、企微/钉钉/飞书（dasep-connector-oa）
- 事件订阅：审核待办、护栏拦截、任务失败、配额超限、实例离线、资产更新、知识库同步失败、磁盘水位、向量配额预警、检索降级、工作流完成
- 模板渲染：事件 → 文案 + 变量 + 深度链接到审核收件箱
- 触达策略：按事件/级别路由、免打扰时段、值班升级
- 可靠性：幂等键、重试、失败降级（绝不阻塞主流程）
- ws 下行接收 + UI 上抛（发侧）：订阅 `notify.platform`（平台通知→notification）+ `dasep/notify/message`（未知 type 兜底→system），收到 `ctx.dasepUi.push` 上抛 + 记日志（`src/sections/ws-inbound.ts`）

## 数据所有权

notify_template（类别 C）

## 依赖

硬依赖：dasep-telemetry（可选）、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不发未脱敏敏感数据到公网
- 不做业务消息营销
- 不做审批决策（→ approval）
- 不做入站收口（→ dasep-channel）
- 插件间一律走事件调用（send() 仅限桌面端 / 本地 UI 使用）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

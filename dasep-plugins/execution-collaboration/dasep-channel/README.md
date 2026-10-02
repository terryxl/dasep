# dasep-channel

> **多渠道接入**
>
> - 职责分层：L4 执行与协同　目录 `dasep-plugins/execution-collaboration/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 22 行、§4 第 22 项、§6 依赖图

## 职责

把"消息从哪来"这一维度收口到一个插件，其余插件不感知渠道差异

## 与聊天窗口 UI 输入的关系

本插件只处理**外部消息渠道**：Web UI 之外的企微 / 钉钉 / 飞书 / 邮件 / Webhook 等入站 →
统一入站事件 `dasep/channel/inbound` → 建会话。

聊天窗口的 **UI 内输入**（`/ @ #` 命令触发、`@` 引用）**不走本插件**，由**输入触发适配器**
处理（命令体系预留的 UI 适配层，见 [command.zh.md §3](../../../docs/dasep/command.zh.md)）：
它消费 `ctx.dasepCommands` 做命令分发与拦截判定，与 channel 的"消息渠道收口"是**两条独立链路**，
不混用。

## 功能清单

- 入站通道：Web UI / 企业微信 / 钉钉 / 飞书 / 邮件 / 开放 API / Webhook
- 统一入站协议：各渠道消息 → 统一入站事件 dasep/channel/inbound → dasep-session 建会话（渠道协议适配由 dasep-connector-oa / dasep-connector-mail 等提供，channel 只做收口）
- 出站推送：回复推回原渠道（接 notify）
- 渠道身份映射：渠道用户 ↔ DASEP 用户（接 rbac）
- 附件落地：渠道附件 → doc-pipeline
- 卡片交互回调：IM 卡片按钮 → 审核 / 确认（接 approval）
- 限流与去重：按渠道 QPS + 消息去重

## 数据所有权

channel_binding（类别 A：渠道用户映射属组织数据）

## 依赖

硬依赖：dasep-session、dasep-notify

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做会话管理
- 不做审批状态机
- 不做渠道专属协议实现（→ dasep-connector-oa / dasep-connector-mail）
- 不存消息原文

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

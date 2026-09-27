# dasep-audit

**作用：审计日志插件**
> append-only 合规轨迹，记录谁用了什么 prompt/skill/连接器、读了什么数据、批了什么；喂合规与计费。

## 功能清单
- 操作审计（prompt/skill/连接器/知识库访问）
- 审批审计（谁发起/谁批/结果）
- 数据访问审计
- 审计落库（append-only）
- 审计查询接口

## 职责
- 订阅 telemetry/执行事件产出审计记录
- 对外暴露审计查询服务
- 不做：遥测采集（由 telemetry-monitor 负责）

## 部署模式归属
- 本地开源模式（免费）：审计落本地 store
- SaaS 增值模式（收费）：审计上报云端（经 saas-manager），本节点保留副本

> 骨架已创建，代码待实现；具体接口与数据流见 plugins/README.md 对应条目。

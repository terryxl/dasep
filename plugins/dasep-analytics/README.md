# dasep-analytics

**作用：运营分析/BI 插件**
> 基于 telemetry + token-meter 出用量/成本/ROI 看板，证明 SaaS 收费价值。

## 功能清单
- 用量看板（按用户/会话/Agent/连接器）
- 成本看板（token 成本/ROI）
- 热门 prompt/skill/连接器排行
- 导出与定时报表

## 职责
- 消费 telemetry-monitor + token-meter 数据聚合
- 对外暴露分析查询服务
- 不做：计量采集（由 token-meter 负责）

## 部署模式归属
- 本地开源模式（免费）：看板数据来自本地遥测/计量
- SaaS 增值模式（收费）：看板由云端汇总多节点数据，本节点上报明细

> 骨架已创建，代码待实现；具体接口与数据流见 plugins/README.md 对应条目。

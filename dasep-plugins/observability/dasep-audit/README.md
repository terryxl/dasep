# dasep-audit

> **审计与操作日志（双通道）**
>
> - 职责分层：L6 观测　目录 `dasep-plugins/observability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 35 行、§4 第 35 项、§6 依赖图

## 职责

合规与追溯的落点。append-only + hash chain，不可篡改。与 telemetry 的区别是"可聚合 vs 不可篡改"

## 功能清单

- 通道 A · 操作日志（配置变更视角）：授权变更、模型配置变更、插件启停、资产安装卸载、连接器增删、策略变更 → operation_log
- 通道 B · 审计日志（数据访问视角）：谁通过哪个 Skill/连接器读取/写入了什么、批了什么、导出过什么 → audit_log
- 消费内核会话事件：工具调用与结果、审核询问/决定/策略、沙箱模式、权限预置、Agent 创建/销毁/错误、子智能体、LLM 重试
- 消费 dasep 事件：dasep/grant/*、dasep/asset/*、dasep/egress/assertion、凭证使用（仅 credentialRef）
- ★ 工具载荷捕获：captureToolPayload 开关，捕获后必须脱敏再落库；口径见 1.4.4
- 落点：本地 db/（类别 A；SaaS 模式下同步上报云端，受租户开关控制）
- 双模式：租户可关闭云端上报，仅本地留存，且本地保留期更长
- 保留策略 + 归档冷存：按天 / 按月分区、超期归档
- 查询与导出：界面查询 + 批量导出
- 合规报表：高危操作专项、离职用户操作追溯
- 完整性：append-only + hash chain

## 数据所有权

operation_log、audit_log（类别 A）

## 依赖

硬依赖：dasep-store-sql、dasep-telemetry（可选）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不存会话原文到云端
- 不实现冷存后端
- 不做告警通知（→ notify）
- 不自建指标聚合（→ telemetry）
- 不存凭证明文

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

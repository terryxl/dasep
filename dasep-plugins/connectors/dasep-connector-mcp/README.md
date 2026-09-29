# dasep-connector-mcp

> **MCP 双向桥接**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 33 行、§4 第 33 项、§6 依赖图

## 职责

让 DASEP 既能吃外部 MCP 工具，又能被外部 MCP 客户端使用，一次打通生态

## 功能清单

- 入站：外部 MCP Server 工具聚合进 DASEP 工具集
- 出站：DASEP 连接器实例 / action 导出为 MCP Server（出站监听默认仅本机回环；需对外 / 内网暴露时显式开启并鉴权，不受 §7.1 一刀切约束）
- 传输：stdio / SSE / Streamable HTTP
- 工具名空间隔离：connectorId.action 前缀，避免撞名
- 权限映射：MCP 工具 → AssetRef，纳入 rbac + Skill allow_tools
- 凭证走 vault，不进配置
- 健康检查与熔断：不可用时工具自动摘除

## 数据所有权

mcp_server（类别 B：本地连接配置）

## 依赖

硬依赖：dasep-connector-core、dasep-rbac

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不自研 MCP 协议实现（内核已有 MCP 能力）
- 不做权限判定（→ rbac）
- 不绕过 skill-guard 暴露未声明工具

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

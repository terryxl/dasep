# dasep-control-plane

> **管控面 SPI 与本地实现**
>
> - 职责分层：L1 管控与安全　目录 `dasep-plugins/control-security/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 4 行、§4 第 4 项、§6 依赖图

## 职责

策略与元数据的唯一来源。定义 13 域 SPI，并提供"本地实现"这一默认实现

## 功能清单

- 定义 IControlPlane SPI，13 域严格对齐 1.7：
- identity() org() grants() modelKeys() subscription() assetCatalog() market() telemetry() operationLog() auditLog() approvalPolicy() vectorConfig() instances()
- 本地实现（默认）：完全离线，数据落本机，配置入口由桌面宿主 / DSH 自带管理页承担（本地模式下 1.4.2 的真实元数据即由此权威）
- 远程实现：dasep-remote-client 接入官方 SaaS 或客户自研平台
- 策略缓存：拉取后缓存，离线用最后快照并标 stale（铁律 DB-2 / DB-4）
- 一致性：策略版本号 + ETag，避免每次会话全量拉
- 模式切换：local ⇄ remote 只换实现，不改任何业务插件（铁律 L-8）
- 权威源声明：每域携带 authority: 'local' \| 'cloud' \| 'customer'，业务插件据此决定读写方向
- 离线预算：下发 offlineGraceHours 与各域缓存有效期

## 数据所有权

control_plane_cache（类别 A；本地模式下升级为权威）

## 依赖

硬依赖：dasep-store-sql（本地实现）、dasep-remote-client（远程实现，二者互斥）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做业务执行
- 不做流量中转
- 不存原始文档
- 不存会话原文
- 不做权限判定（只提供策略，由 rbac 判定）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

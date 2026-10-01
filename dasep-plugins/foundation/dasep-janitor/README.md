# dasep-janitor

> **本机运维与缓存治理**
>
> - 职责分层：L0 底座与本机治理　目录 `dasep-plugins/foundation/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 3 行、§4 第 3 项、§6 依赖图

## 职责

客户端"水电煤"运维：保证磁盘不爆、缓存不脏、数据库不慢

## 功能清单

- 缓存清理：驱动 IFileCache 的 LRU + TTL + 磁盘水位清理
- 磁盘水位守护：cache/temp/logs/db 各自上限，按优先级淘汰
- 临时文件清理：解析中间产物、Embedding 中间态
- 过期向量清理：源文件已删 / 权威库已删的本地副本
- 日志轮转：按天切分、按大小压缩、按保留期删
- 关系库维护：VACUUM、WAL checkpoint、旧会话清理
- 缓存重建：一键清空 A 类缓存并从管控面全量重建（铁律 DB-3）
- 用户可见：目录占用看板 + 一键清理，明确区分"可安全清空"与"重要数据"
- 预警联动：发 dasep/cache/pressure，由 dasep-notify 触达

## 数据所有权

janitor_stat（类别 C）

## 依赖

硬依赖：dasep-storage、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不删业务数据（需用户确认）
- 不删审计（保留期归 audit）
- 不碰 config/
- 不直接调 dasep-notify（发事件，避免成环，见 2.3）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

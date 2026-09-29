# dasep-connector-wiki

> **远程知识源**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 32 行、§4 第 32 项、§6 依赖图

## 职责

把已有的企业 Wiki 变成知识源。只做"源适配"，不进入知识管线之后

## 功能清单

- 平台适配：语雀、飞书知识库、钉钉知识库、Confluence
- 只实现 SourceProvider 契约：列举文档、目录查询、取回正文与附件、增量游标
- 接入管线：交给 knowledge-ingest 统一扫描与向量化
- 权限求交：源站权限 ∩ DASEP 权限，防越权检索
- 多租户空间映射

## 数据所有权

wiki_space_map（类别 A）

## 依赖

硬依赖：dasep-connector-core

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做 RAG
- 不做向量化
- 不长期存文档正文
- 不做切片（→ doc-pipeline）
- 不做权限判定（→ rbac）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

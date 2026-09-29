# dasep-store-sql

> **业务域仓储**
>
> - 职责分层：L7 持久化　目录 `dasep-plugins/persistence/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 36 行、§4 第 36 项、§6 依赖图

## 职责

全系统唯一允许建业务表的地方。存储的"业务面"

## 功能清单

- 业务域表（本插件拥有）：user_preference installation profile grant subject resource asset asset_install kb_binding prompt_pack skill skill_version tool_allowlist connector_instance adapter_profile mcp_server vault_secret control_plane_cache vector_source ingest_state rag_stat guardrail_policy telemetry_event metric_agg operation_log audit_log approval_task notify_template channel_binding oa_mapping wiki_space_map market_record workflow_run workflow_run_state janitor_stat session_binding 等（app_config 为本机全局配置，落 config/ 经 IAppConfigStore，见 3.5）
- Schema 迁移：版本号、向前迁移、失败回滚
- 事务与连接池：批量写审计 / 遥测的事务边界
- 域仓储 API：按域暴露增删改查，供业务插件消费
- 引擎注入：启动时实例化并暴露 IAppDb / IAppConfigStore / IFileCache
- 崩溃恢复：WAL 模式、备份策略
- 表元数据登记：每表声明 A/B/C/D 类别与权威源（铁律 DB-1）

## 数据所有权

全部业务表

## 依赖

硬依赖：dasep-storage

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做多驱动选择（客户端单一引擎）
- 不存向量（→ store-vector）
- 不存会话原文
- 不自研存储引擎
- 不含业务逻辑

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

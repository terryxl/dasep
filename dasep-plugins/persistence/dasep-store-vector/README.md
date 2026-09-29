# dasep-store-vector

> **向量持久化**
>
> - 职责分层：L7 持久化　目录 `dasep-plugins/persistence/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 37 行、§4 第 37 项、§6 依赖图

## 职责

向量的唯一读写通道，与 knowledge-ingest（决定写哪）和 rag-bridge（决定查什么）严格分离

## 功能清单

- 向量读写 primitive：upsert() / query() / deleteBySource() / stats()
- ★ 三态驱动：本地 / 平台托管 / 客户自有 BYO
- 本地副本双写：本地缓存副本 + 权威库；本地副本明确非权威源（C 类）
- 出网断言：BYO 模式下写入目标必须在 guardrail 出网白名单内，越界拒绝并告警
- 集合与分区：按 租户/部门/知识库/文档 分区
- 索引管理：维度对齐、索引类型、距离度量
- 弱一致增量同步 + 版本标记
- 副本容量治理：LRU 淘汰、磁盘水位（发事件给 janitor）
- 配额执行：集合数 / 向量数上限，80% 预警，超限按策略执行（接 entitlement）
- 中继同步钩子：供可选内网中继复制副本
- 维度保护：换 Embedding 模型时拒绝混写，提示重建

## 数据所有权

向量集合元数据（类别 A）

## 依赖

硬依赖：dasep-vault、dasep-store-sql（集合元数据）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做重排
- 不做权限过滤
- 不做切片
- 不做 Embedding
- 不决定写入目的地（→ knowledge-ingest）
- 不做检索编排（→ rag-bridge）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

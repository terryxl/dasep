# dasep-knowledge-ingest

> **知识摄取**
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 18 行、§4 第 18 项、§6 依赖图

## 职责

知识进入向量世界的唯一通道。决定"扫什么、切完写哪、多久扫一次"

## 功能清单

- 知识源注册：本地指定目录（多目录）、NAS / SMB 共享盘、单文件上传、连接器远程知识源（SourceProvider SPI）
- 目录扫描：递归、扩展名黑白名单、大小与数量上限
- 定时向量化：可配周期（默认空闲触发 + 定时兜底），增量扫描（mtime + size + 内容哈希）
- 管线编排：扫描 → doc-pipeline 解析/切片/Embedding → 统一落库（本地副本 + 权威库）
- ★ 写入目标断言：按 1.6 三态决定写入目的地；模式 A 下只允许写客户 endpoint，越界即拒绝并告警
- 上传边界（硬约束）：只上传切片与向量，绝不上传原始文件（L-3）
- 删除与归档：源文件删除 → 副本同步清理；软删除保留 N 天可恢复
- 同步状态：每源文档数、失败数、上次同步时间、失败原因
- 变更事件：dasep/knowledge/indexed / stale，通知关联知识库与角色包
- 多知识库隔离：按 知识库 × 部门 分区
- 配额预警：80% 触发 quota-warning（接 entitlement + janitor）
- 重建支持：切换向量三态或换 Embedding 模型时一键全量重建

## 数据所有权

vector_source、ingest_state（类别 A）

## 依赖

硬依赖：dasep-doc-pipeline、dasep-store-vector、dasep-control-plane、dasep-entitlement、dasep-guardrail

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做检索
- 不做解析算法
- 不做权限判定（接 rbac 结论）
- 不存原始文档
- 不实现向量引擎（→ store-vector）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

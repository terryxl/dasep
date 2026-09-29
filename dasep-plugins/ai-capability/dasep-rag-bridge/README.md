# dasep-rag-bridge

> **检索桥接**
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 19 行、§4 第 19 项、§6 依赖图

## 职责

上层 Agent 与检索世界之间唯一的门。所有 RAG 需求只依赖它

## 功能清单

- 统一检索接口：query() / retrieve()，上层 Agent 只依赖本插件
- 三级检索顺序：本机缓存副本 →（开中继）内网中继副本 → 权威向量库；弱一致，缓存缺失自动降级
- 权限前置过滤：按 租户-部门-用户 + 知识库归属过滤（部门级隔离）
- Rerank：调用 Rerank 模型（配置来自 model-router），Top-N 精排
- 溯源返回：引用片段 + 原文定位（文件、页码、坐标）+ 来源标识
- 调用监控：耗时、命中率、空结果率、Top-K 分布
- ★ 降级链执行：严格实现 1.9.1 的 L0→L3，任何降级都显式标注并上报 dasep/rag/degraded
- 限流：单用户 QPS、排队超时转降级
- 上下文组装：把检索结果交给 dasep-session 注入

## 数据所有权

rag_stat（类别 C）

## 依赖

硬依赖：dasep-store-vector、dasep-rbac、dasep-model-router

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做向量化
- 不做切片
- 不做解析
- 不做重排模型管理（→ model-router）
- 不直连向量库实现细节
- 不决定上下文注入时机

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。

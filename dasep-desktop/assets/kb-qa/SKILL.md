---
name: kb-qa
description: 检索企业私有知识库（制度、SOP、历史项目 FAQ），答案带原文引用；按当前用户权限过滤文档。
triggers: [/kb]
allow_tools: [kb_search, kb_filter_by_permission]
permission: read-only
risk: low
write_ops: false
output_format: 答案 + 原文引用（来源 / 片段）
disable-model-invocation: true

---

# 企业知识库问答

回答企业私有知识库相关问题：

1. `kb_search`：检索企业知识库（制度 / SOP / 历史项目 FAQ），返回带原文引用的答案。
2. `kb_filter_by_permission`：按当前用户权限过滤可见文档。

约束：只读技能；检索走 dasep RAG 链路（rag-bridge + knowledge-ingest + store-vector），
权限过滤走 dasep-rbac。不修改知识库。

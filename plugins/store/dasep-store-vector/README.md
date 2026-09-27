## dasep‑store‑vector 向量存储插件

1. 对外提供统一向量存储抽象服务接口 IVectorStore
2. 管理向量库客户端连接；支持本地向量引擎 (chroma/sqlite‑vec)，支持外部云端向量库 Milvus/Qdrant
3. 提供向量新增、删除、向量检索、清空集合能力
4. dasep‑rag‑bridge 依赖本插件做向量读写
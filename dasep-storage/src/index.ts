/**
 * dasep-storage —— 持久化具体实现层。
 *
 * 本文件**只做再导出**：具体实现按职责分在 db / cache / config / log / secret 五个子模块，
 * 各自的 index.ts 同样是纯导出。宿主只需 `import { ... } from '@dasep-ai/storage'`。
 */
export * from './db/index.ts'
export * from './cache/index.ts'
export * from './config/index.ts'
export * from './log/index.ts'

// ---------- 个人偏好：~/.dasep/storage/PREFERENCE.md（用户可手改，每行一条）----------
export * from './preference/index.ts'

// ---------- 机密与凭据：内存存储（DEK / access_token）+ 钥匙串（refresh_token）----------
export * from './secret/index.ts'

// ---------- 向量：IVectorStore 的 sqlite-vec / Qdrant / 云端实现 + 两个 factory ----------
export * from './vector/index.ts'

// ---------- 资产授权：授权清单本地快照落盘兜底（内存直接用现有 set/get）----------
export * from './authorization/index.ts'

// ---------- 摄取：doc-pipeline 增量状态落盘（指纹 + lastScan）----------
export * from './ingest/index.ts'

// ---------- 知识索引：BM25 全文倒排 + source→chunkIds 溯源映射 ----------
export * from './knowledge-index/index.ts'

// ---------- 错误缓冲：error.json 落盘（错误上报前持久化，~/.dasep/log/error.json）----------
export * from './error/index.ts'

// ---------- openapi-forge：~/.dasep 落点解析 + 本地加密凭据库（加解密在 dasep-common/crypto）----------
export * from './forge/index.ts'
/**
 * 知识库索引工厂（dasep-storage / knowledge-index）
 *
 * 宿主启动时用这里组装「目录 → 索引 store」，内部模块不感知配置文件。
 */

import { getDbRoot } from '@dasep-ai/common'
import { KnowledgeIndexStore, type KnowledgeIndexStoreOptions } from './knowledge-index-store.ts'

export type { KnowledgeIndexStoreOptions }

/**
 * 创建知识库本地索引 store（BM25 + source→chunkIds）。目录缺省取 `getDbRoot()`，
 * 即 `~/.dasep/storage`；需自定义目录（多实例/隔离）时传 `storageDir`。
 */
export function createKnowledgeIndexStore(opts?: KnowledgeIndexStoreOptions): KnowledgeIndexStore {
    return new KnowledgeIndexStore(opts?.storageDir ?? getDbRoot())
}

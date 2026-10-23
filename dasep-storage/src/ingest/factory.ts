/**
 * 摄取状态工厂（dasep-storage / ingest）
 *
 * 宿主启动时用这里组装「目录 → 摄取状态 store」，内部模块不感知配置文件。
 */

import { getDbRoot } from '@dasep-ai/common'
import { DocIngestStateStore, type DocIngestStateStoreOptions } from './doc-ingest-state-store.ts'

export type { DocIngestStateStoreOptions }

/**
 * 创建摄取增量状态 store。目录缺省取 `getDbRoot()`，即 `~/.dasep/storage`；
 * 两套知识库扫描各自独立文件（`doc-ingest-state.<scope>.json`）。
 * 需自定义目录（多实例/隔离）时传 `storageDir`。
 */
export function createDocIngestStateStore(opts?: DocIngestStateStoreOptions): DocIngestStateStore {
    return new DocIngestStateStore(opts?.storageDir ?? getDbRoot())
}

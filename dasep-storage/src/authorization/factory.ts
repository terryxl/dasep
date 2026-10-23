/**
 * 授权快照工厂（dasep-storage / authorization）
 *
 * 宿主启动时用这里组装「目录 → 快照 store」，内部模块不感知配置文件。
 */

import { getDbRoot } from '@dasep-ai/common'
import {
    AuthorizationSnapshotStore,
    type AuthorizationSnapshotStoreOptions,
} from './authorization-snapshot-store.ts'

export type { AuthorizationSnapshotStoreOptions }

/** 创建授权清单本地快照。目录默认 `getDbRoot()`，即 `~/.dasep/storage`。 */
export function createAuthorizationSnapshotStore(
    opts?: AuthorizationSnapshotStoreOptions,
): AuthorizationSnapshotStore {
    return new AuthorizationSnapshotStore(opts?.storageDir ?? getDbRoot())
}

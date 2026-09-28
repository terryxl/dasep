/**
 * dasep-storage —— 持久化具体实现层。
 * 只消费 dasep-common 导出的路径接口 + 存储抽象接口，做真实实现；
 * 对外仅暴露工厂/实例，不暴露底层 sqlite 细节。
 * 宿主（desktop/cli）启动时调用工厂创建全局单例，再注入插件上下文。
 */
import { join } from 'node:path'
import {
    getDataRoot,
    getCacheRoot,
    getConfigRoot,
    DIR_NAMES,
    type IAppDb,
    type IFileCache,
    type IAppConfigStore,
} from 'dasep-common'
import { SqliteAppDb } from './db/sqlite-app-db.ts'
import { LruFileCache } from './cache/lru-file-cache.ts'
import { JsonConfigStore } from './config/json-config-store.ts'

/** 创建核心业务数据库实例（默认 %LOCALAPPDATA%\DASEP\db\dasep.db）。 */
export function createAppDb(dbFileName = 'dasep.db'): IAppDb {
    const dbPath = join(getDataRoot(), DIR_NAMES.db, dbFileName)
    return new SqliteAppDb(dbPath)
}

/** 创建文件缓存实例（默认 %LOCALAPPDATA%\DASEP\cache）。 */
export function createFileCache(): IFileCache {
    return new LruFileCache(getCacheRoot())
}

/** 创建配置存储实例（默认 %LOCALAPPDATA%\DASEP\config）。 */
export function createConfigStore(): IAppConfigStore {
    return new JsonConfigStore(getConfigRoot())
}

// 实现类也一并导出，便于宿主按需直接 new / 单测。
export { SqliteAppDb } from './db/sqlite-app-db.ts'
export { LruFileCache } from './cache/lru-file-cache.ts'
export { JsonConfigStore } from './config/json-config-store.ts'

/**
 * 缓存工厂（dasep-storage / cache）
 */

import { getCacheRoot, type IFileCache } from '@dasep-ai/common'
import { LruFileCache } from './lru-file-cache.ts'

export type { IFileCache }

/** 创建文件缓存实例（默认 ~/.dasep\cache）。 */
export function createFileCache(): IFileCache {
    return new LruFileCache(getCacheRoot())
}

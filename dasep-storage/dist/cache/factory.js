/**
 * 缓存工厂（dasep-storage / cache）
 */
import { getCacheRoot } from 'dasep-common';
import { LruFileCache } from "./lru-file-cache.js";
/** 创建文件缓存实例（默认 ~/.dasep\cache）。 */
export function createFileCache() {
    return new LruFileCache(getCacheRoot());
}
//# sourceMappingURL=factory.js.map
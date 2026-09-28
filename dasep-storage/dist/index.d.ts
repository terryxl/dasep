import { type IAppDb, type IFileCache, type IAppConfigStore } from 'dasep-common';
/** 创建核心业务数据库实例（默认 %LOCALAPPDATA%\DASEP\db\dasep.db）。 */
export declare function createAppDb(dbFileName?: string): IAppDb;
/** 创建文件缓存实例（默认 %LOCALAPPDATA%\DASEP\cache）。 */
export declare function createFileCache(): IFileCache;
/** 创建配置存储实例（默认 %LOCALAPPDATA%\DASEP\config）。 */
export declare function createConfigStore(): IAppConfigStore;
export { SqliteAppDb } from './db/sqlite-app-db.ts';
export { LruFileCache } from './cache/lru-file-cache.ts';
export { JsonConfigStore } from './config/json-config-store.ts';
//# sourceMappingURL=index.d.ts.map
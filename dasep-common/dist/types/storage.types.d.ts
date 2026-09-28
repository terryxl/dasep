/**
 * dasep 存储抽象接口（契约层，只写类型，无实现）。
 *
 * 具体实现位于独立顶层包 `dasep-storage`；本包（dasep-common）只定义契约。
 * 插件/业务代码仅依赖这里的类型，运行时由宿主（desktop/cli）注入实现实例，
 * 插件禁止直接 import `dasep-storage` 或自己 new sqlite。
 */
/** 核心业务数据库抽象。SqliteAppDb 实现；封装打开、迁移、事务、查询、关闭。 */
export interface IAppDb {
    /** sqlite 文件绝对路径 */
    readonly dbPath: string;
    /** 打开数据库（幂等）；必要时自动建表/迁移 */
    open(): Promise<void>;
    /** 执行版本化迁移（DDL/初始化数据） */
    migrate(): Promise<void>;
    /** 事务包装：函数内抛错则回滚 */
    transaction<T>(fn: () => Promise<T>): Promise<T>;
    /** 执行写 SQL（INSERT/UPDATE/DELETE/DDL），params 为 `?` 占位参数 */
    exec(sql: string, params?: unknown[]): Promise<void>;
    /** 执行查询，返回行数组 */
    query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
    /** 关闭数据库连接 */
    close(): Promise<void>;
}
/** 文件缓存抽象。LruFileCache 实现；支持 TTL、LRU 淘汰、可被安全清空。 */
export interface IFileCache {
    /** 缓存根目录绝对路径 */
    readonly cacheDir: string;
    /** 按 key 取缓存内容；未命中返回 undefined */
    get(key: string): Promise<Buffer | undefined>;
    /** 写入缓存；ttlMs 可选，过期后可被 prune 清理 */
    set(key: string, data: Buffer | string, ttlMs?: number): Promise<void>;
    /** key 是否存在（含未过期校验） */
    has(key: string): Promise<boolean>;
    /** 删除单个 key；返回是否删除成功 */
    delete(key: string): Promise<boolean>;
    /** 清空整个缓存目录 */
    clear(): Promise<void>;
    /** 按 LRU 策略淘汰，直到占用不超过 maxBytes 且无超过 maxAgeMs 的条目；返回清理条目数 */
    prune(maxBytes?: number, maxAgeMs?: number): Promise<number>;
}
/** 配置存储抽象。JsonConfigStore 实现；json/yaml 读写、section 化。 */
export interface IAppConfigStore {
    /** 配置根目录绝对路径 */
    readonly configDir: string;
    /** 读取某个 section（一个配置文件）整体 */
    read<T = Record<string, unknown>>(section: string): Promise<T | undefined>;
    /** 读取某个 key（点分路径，如 "ui.theme"），无则返回 fallback */
    get<T>(key: string, fallback?: T): Promise<T>;
    /** 合并写某个 key 到所属 section */
    set<T>(key: string, value: T): Promise<void>;
    /** 覆盖写某个 section（整个文件） */
    write(section: string, value: unknown): Promise<void>;
    /** 删除某个 key */
    remove(key: string): Promise<void>;
}
//# sourceMappingURL=storage.types.d.ts.map
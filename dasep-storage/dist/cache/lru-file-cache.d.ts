import type { IFileCache } from 'dasep-common';
export declare class LruFileCache implements IFileCache {
    readonly cacheDir: string;
    constructor(cacheDir: string);
    private readMeta;
    private writeMeta;
    private isExpired;
    get(key: string): Promise<Buffer | undefined>;
    set(key: string, data: Buffer | string, ttlMs?: number): Promise<void>;
    has(key: string): Promise<boolean>;
    delete(key: string): Promise<boolean>;
    clear(): Promise<void>;
    prune(maxBytes?: number, maxAgeMs?: number): Promise<number>;
    private deleteByHash;
}
//# sourceMappingURL=lru-file-cache.d.ts.map
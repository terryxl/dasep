import type { IAppDb } from 'dasep-common';
export declare class SqliteAppDb implements IAppDb {
    readonly dbPath: string;
    private db;
    constructor(dbPath: string);
    private ensureOpen;
    open(): Promise<void>;
    migrate(): Promise<void>;
    transaction<T>(fn: () => Promise<T>): Promise<T>;
    exec(sql: string, params?: unknown[]): Promise<void>;
    query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
    close(): Promise<void>;
}
//# sourceMappingURL=sqlite-app-db.d.ts.map
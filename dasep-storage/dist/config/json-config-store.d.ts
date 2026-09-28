import type { IAppConfigStore } from 'dasep-common';
export declare class JsonConfigStore implements IAppConfigStore {
    readonly configDir: string;
    constructor(configDir: string);
    private readFileRaw;
    private writeSection;
    read<T = Record<string, unknown>>(section: string): Promise<T | undefined>;
    get<T>(key: string, fallback?: T): Promise<T>;
    set<T>(key: string, value: T): Promise<void>;
    write(section: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
}
//# sourceMappingURL=json-config-store.d.ts.map
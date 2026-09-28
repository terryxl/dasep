/**
 * JsonConfigStoreAdapter — 把通用 JsonConfigStore 适配成 IConfigStore
 *
 * 差异点：
 *   - readSection：JsonConfigStore.read 对空对象返回 undefined，这里统一成 {}（稀疏文件语义）
 *   - removeSection：JsonConfigStore.remove 是「点分 key 删除」，这里需要「删整个 section 文件」
 */
import type { ConfigValue, IConfigStore } from 'dasep-common';
import type { JsonConfigStore } from './json-config-store.ts';
export declare class JsonConfigStoreAdapter implements IConfigStore {
    private readonly inner;
    constructor(inner: JsonConfigStore);
    readSection(section: string): Promise<Record<string, ConfigValue>>;
    writeSection(section: string, value: Record<string, ConfigValue>): Promise<void>;
    removeSection(section: string): Promise<void>;
}
//# sourceMappingURL=json-config-store-adapter.d.ts.map
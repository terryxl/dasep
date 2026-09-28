/**
 * JsonConfigStoreAdapter — 把通用 JsonConfigStore 适配成 IConfigStore
 *
 * 差异点：
 *   - readSection：JsonConfigStore.read 对空对象返回 undefined，这里统一成 {}（稀疏文件语义）
 *   - removeSection：JsonConfigStore.remove 是「点分 key 删除」，这里需要「删整个 section 文件」
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
export class JsonConfigStoreAdapter {
    inner;
    constructor(inner) {
        this.inner = inner;
    }
    async readSection(section) {
        return (await this.inner.read(section)) ?? {};
    }
    async writeSection(section, value) {
        await this.inner.write(section, value);
    }
    async removeSection(section) {
        rmSync(join(this.inner.configDir, `${section}.json`), { force: true });
    }
}
//# sourceMappingURL=json-config-store-adapter.js.map
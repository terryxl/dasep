/**
 * JsonConfigStoreAdapter — 把通用 JsonConfigStore 适配成 IConfigStore
 *
 * 差异点：
 *   - readSection：JsonConfigStore.read 对空对象返回 undefined，这里统一成 {}（稀疏文件语义）
 *   - removeSection：JsonConfigStore.remove 是「点分 key 删除」，这里需要「删整个 section 文件」
 */

import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfigValue, IConfigStore } from '@dasep-ai/common'
import type { JsonConfigStore } from './json-config-store.ts'

export class JsonConfigStoreAdapter implements IConfigStore {
    private readonly inner: JsonConfigStore

    constructor(inner: JsonConfigStore) {
        this.inner = inner
    }

    async readSection(section: string): Promise<Record<string, ConfigValue>> {
        return (await this.inner.read<Record<string, ConfigValue>>(section)) ?? {}
    }

    async writeSection(section: string, value: Record<string, ConfigValue>): Promise<void> {
        await this.inner.write(section, value)
    }

    async removeSection(section: string): Promise<void> {
        rmSync(join(this.inner.configDir, `${section}.json`), { force: true })
    }
}

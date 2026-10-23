/**
 * 个人偏好工厂（dasep-storage / preference）
 *
 * 宿主启动时用这里组装「配置 → store」，内部模块不感知配置文件。
 */

import {
    getDbRoot,
    normalizePreferenceConfig,
    type ConfigValue,
    type IConfigService,
    type IPreferenceConfig,
} from '@dasep-ai/common'
import { PreferenceStore, type PreferenceStoreOptions } from './preference-store.ts'

export type { PreferenceStoreOptions }

/** 创建偏好存储。目录默认 `getDbRoot()`，即 `~/.dasep/storage`。 */
export function createPreferenceStore(opts?: PreferenceStoreOptions): PreferenceStore {
    return new PreferenceStore(opts?.storageDir ?? getDbRoot(), opts)
}

/**
 * 从 `~/.dasep/config/app.json` 的 `preference` 节点读配置。
 *
 * 与 `loadLogConfig` 同一口径：读不到 / 字段非法一律回落默认，**不抛错**
 * （配置写坏不该拖垮偏好读写）。
 */
export async function loadPreferenceConfig(configService: IConfigService): Promise<IPreferenceConfig> {
    try {
        const app = await configService.readGlobal<{ preference?: ConfigValue }>()
        return normalizePreferenceConfig(app?.preference)
    } catch {
        return normalizePreferenceConfig(undefined)
    }
}

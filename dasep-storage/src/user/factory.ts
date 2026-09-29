/**
 * 用户画像工厂（dasep-storage / user）
 *
 * 宿主启动时用这里组装「配置 → store」，内部模块不感知配置文件。
 */

import {
    getDbRoot,
    normalizeUserProfileConfig,
    type ConfigValue,
    type IConfigService,
    type IUserProfileConfig,
} from 'dasep-common'
import { UserProfileStore, type UserProfileStoreOptions } from './user-profile-store.ts'

export type { UserProfileStoreOptions }

/** 创建画像存储。目录默认 `getDbRoot()`，即 `~/.dasep/storage`。 */
export function createUserProfileStore(opts?: UserProfileStoreOptions): UserProfileStore {
    return new UserProfileStore(opts?.storageDir ?? getDbRoot(), opts)
}

/**
 * 从 `~/.dasep/config/app.json` 的 `userProfile` 节点读配置。
 *
 * 与 `loadLogConfig` 同一口径：读不到 / 字段非法一律回落默认，**不抛错**
 * （配置写坏不该拖垮画像读写）。
 */
export async function loadUserProfileConfig(configService: IConfigService): Promise<IUserProfileConfig> {
    try {
        const app = await configService.readGlobal<{ userProfile?: ConfigValue }>()
        return normalizeUserProfileConfig(app?.userProfile)
    } catch {
        return normalizeUserProfileConfig(undefined)
    }
}

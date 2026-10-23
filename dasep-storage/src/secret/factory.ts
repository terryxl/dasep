/**
 * 机密与凭据存储工厂（dasep-storage / secret）
 *
 * 口径见 docs/dasep/crypto.zh.md §6。
 *
 * 三个存储各管一段，**不要混用**：
 *
 *   createMemorySecretStore()        租户 DEK + access_token，仅内存，零落盘
 *   createKeychainRefreshTokenStore() refresh_token，系统钥匙串
 *
 * 典型装配（宿主启动时一次）：
 *
 *   const secrets    = createMemorySecretStore()
 *   const refreshBox = createKeychainRefreshTokenStore()
 *
 *   // 登录
 *   refreshBox.setRefreshToken(rt)
 *   secrets.setAccessToken(at)
 *   const dek = await fetchTenantDek()
 *   secrets.setTenantDek(dek)
 *   dek.fill(0)                                   // 自己的那份可以清了
 *
 *   // 登出 —— 必须清内存，refresh_token 清不清由用户选"保持登录"与否
 *   secrets.clearAll()
 */

import type { IKeychainRefreshTokenStore, IMemorySecretStore } from '@dasep-ai/common'
import { MemorySecretStore } from './memory-secret-store.ts'
import {
    KeychainRefreshTokenStore,
    type IKeychainRefreshTokenStoreOptions,
} from './keychain-refresh-token-store.ts'

export type { IKeychainRefreshTokenStoreOptions }

/** 创建内存机密存储（租户 DEK / access_token） */
export function createMemorySecretStore(): IMemorySecretStore {
    return new MemorySecretStore()
}

/** 创建 refresh_token 的钥匙串存储。**不可用时不降级**，见 crypto.zh.md §6 */
export function createKeychainRefreshTokenStore(opts?: IKeychainRefreshTokenStoreOptions): IKeychainRefreshTokenStore {
    return new KeychainRefreshTokenStore(opts)
}

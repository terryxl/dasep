/**
 * KeychainRefreshTokenStore —— refresh_token 的系统钥匙串存储。
 *
 * 口径见 docs/dasep/CRYPTO.zh.md §6「与认证凭证的处置区分」。
 *
 * **刻意只暴露 refresh_token 的读写，不提供通用接口。** 钥匙串在本方案里
 * 只服务这一个用途；一旦做成通用机密库，"refresh_token 才有资格进钥匙串"
 * 这条区分就没意义了。
 *
 * 与另外两类的分工：
 *   - 租户 DEK      → {@link MemorySecretStore}，每次启动重取，零落盘
 *   - access_token  → {@link MemorySecretStore}，短生命周期
 *   - refresh_token → **本类**，唯一需要 at-rest 保护的那个
 *
 * **不降级**：后端不可用时抛 `KEYCHAIN_UNAVAILABLE`。
 * 悄悄改写成明文文件 = Codex issue #14704 那个坑（见 CRYPTO.zh.md §6）。
 */

import type { IKeychainBackend, IKeychainRefreshTokenStore } from 'dasep-common'
import { APP_DATA_NAME, KeychainError } from 'dasep-common'
import { CliKeychainBackend, UNAVAILABLE_BACKEND_NAME } from './keychain-cli-backend.ts'

/** 不可用时统一给用户的话。措辞要明确：拒绝服务，不降级 */
const UNAVAILABLE_MESSAGE = '系统钥匙串不可用，dasep 不会把登录凭据降级存成明文文件。'

/** 钥匙串里的 service 名。同一台机器上区分不同应用的条目。 */
export const KEYCHAIN_SERVICE = APP_DATA_NAME

/** 钥匙串里的 account 名。本方案只存这一个。 */
export const KEYCHAIN_ACCOUNT_REFRESH_TOKEN = 'refresh_token'

/** KeychainRefreshTokenStore 的入参 */
export interface IKeychainRefreshTokenStoreOptions {
    /** 注入自定义后端；不传则按当前平台用命令行后端 */
    backend?: IKeychainBackend
    /** 透传给默认后端（Windows 落盘路径 / 测试用 platform 覆盖） */
    backendOptions?: { storeFile?: string; platform?: NodeJS.Platform }
}

export class KeychainRefreshTokenStore implements IKeychainRefreshTokenStore {
    private readonly backend: IKeychainBackend

    constructor(opts?: IKeychainRefreshTokenStoreOptions) {
        this.backend = opts?.backend ?? new CliKeychainBackend(opts?.backendOptions)
    }

    /**
     * 当前后端名。**不可用时返回 `unavailable`**，不是抛错——
     * 宿主需要在启动日志里显示"这台机器存不了 token"，那是一次正常的探测。
     */
    get backendName(): string {
        return this.isAvailable() ? this.backend.name : UNAVAILABLE_BACKEND_NAME
    }

    isAvailable(): boolean {
        try {
            return this.backend.isAvailable()
        } catch {
            // 探测本身失败也算不可用，不往上抛
            return false
        }
    }

    /**
     * 每次操作前都自查一遍。
     *
     * 「不降级」这条铁律要由**本类**兜住，不能指望后端自觉：
     * 任何报告自己不可用的后端，都不许被调用。防线放在这一层，
     * 才不会出现"后端悄悄降级成明文文件，上面还以为自己写的是钥匙串"。
     */
    private assertAvailable(code: 'KEYCHAIN_READ_FAILED' | 'KEYCHAIN_WRITE_FAILED' | 'KEYCHAIN_DELETE_FAILED'): void {
        if (!this.isAvailable()) {
            throw new KeychainError('KEYCHAIN_UNAVAILABLE', UNAVAILABLE_MESSAGE, UNAVAILABLE_BACKEND_NAME)
        }
        void code
    }

    async getRefreshToken(): Promise<string | undefined> {
        this.assertAvailable('KEYCHAIN_READ_FAILED')
        const v = await this.backend.read(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT_REFRESH_TOKEN)
        // 空串当"没有"，避免把一次写坏的 token 当成有效值继续用
        return typeof v === 'string' && v.length > 0 ? v : undefined
    }

    async setRefreshToken(token: string): Promise<void> {
        this.assertAvailable('KEYCHAIN_WRITE_FAILED')
        if (typeof token !== 'string' || token.length === 0) {
            await this.clearRefreshToken()
            return
        }
        await this.backend.write(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT_REFRESH_TOKEN, token)
    }

    async clearRefreshToken(): Promise<void> {
        this.assertAvailable('KEYCHAIN_DELETE_FAILED')
        await this.backend.remove(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT_REFRESH_TOKEN)
    }
}

/** 未在钥匙串后端可用时，宿主通常需要给用户一句可执行的话 */
export function describeKeychainUnavailable(): string {
    return UNAVAILABLE_MESSAGE
}

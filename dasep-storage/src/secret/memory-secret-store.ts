/**
 * MemorySecretStore —— 内存机密存储。
 *
 * 口径见 docs/dasep/CRYPTO.zh.md §6「DEK 零落盘」与「与认证凭证的处置区分」。
 *
 * **进程退出即消失，不产生任何 at-rest 副本。** 这是本类存在的全部意义：
 * 租户 DEK 与 access_token 都不许落盘（CONFIG.zh.md §6 禁止把密钥写进 app.json），
 * 但它们需要有地方待着——就是这里。
 *
 * 权威副本只存在于两处，本类都不是：
 *   - 租户 DEK：SaaS 侧 KMS / HSM
 *   - refresh_token：OS 钥匙串（走 {@link KeychainRefreshTokenStore}，不在本类）
 *
 * 本类**不做任何 IO**：不读环境变量、不写文件、不设环境变量。
 */

import { KEY_LEN, type IMemorySecretStore } from 'dasep-common'
import { MEMORY_SECRET_KEYS } from 'dasep-common'

/** 已知的通用键名。防止调用方拼错 key 后静默存进去、再也读不出来。 */
const KNOWN_KEYS: ReadonlySet<string> = new Set<string>(Object.values(MEMORY_SECRET_KEYS))
export class MemorySecretStore implements IMemorySecretStore {
    private readonly items = new Map<string, unknown>()

    // ---------- 通用读写 ----------

    get<T = unknown>(key: string): T | undefined {
        return this.items.get(key) as T | undefined
    }

    set(key: string, value: unknown): void {
        if (value === undefined) {
            // undefined 不是"值"，是"没有"。存进去会让 has() 与 keys() 的语义变模糊。
            this.items.delete(key)
            return
        }
        this.items.set(key, value)
    }

    has(key: string): boolean {
        return this.items.has(key)
    }

    delete(key: string): boolean {
        return this.items.delete(key)
    }

    /** 拷贝一份返回，避免调用方拿到内部 Map 后自己改。 */
    keys(): string[] {
        return [...this.items.keys()]
    }

    clear(): void {
        this.items.clear()
    }

    // ---------- access_token ----------

    getAccessToken(): string | undefined {
        const v = this.get<string>(MEMORY_SECRET_KEYS.accessToken)
        return typeof v === 'string' && v.length > 0 ? v : undefined
    }

    setAccessToken(token: string): void {
        if (typeof token !== 'string' || token.length === 0) {
            // 空串当清除：否则一次失败的刷新可能把"空令牌"写进去，之后每个请求都带上它
            this.clearAccessToken()
            return
        }
        this.set(MEMORY_SECRET_KEYS.accessToken, token)
    }

    clearAccessToken(): void {
        this.delete(MEMORY_SECRET_KEYS.accessToken)
    }

    // ---------- 租户 DEK ----------

    getTenantDek(): Buffer | undefined {
        const v = this.get<Buffer>(MEMORY_SECRET_KEYS.tenantDek)
        return v ? Buffer.from(v) : undefined
    }

    setTenantDek(dek: Uint8Array): void {
        if (!Buffer.isBuffer(dek) && !(dek instanceof Uint8Array)) {
            throw new TypeError(`租户 DEK 必须是 Buffer 或 Uint8Array，收到 ${typeof dek}`)
        }
        if (dek.length !== KEY_LEN) {
            // 早失败：让调用方在写进来就知道长度不对，而不是等到 encryptSecret 才报 AUTH_FAILED
            throw new RangeError(`租户 DEK 必须是 ${KEY_LEN} 字节（AES-256），收到 ${dek.length} 字节`)
        }
        // 拷贝一份：调用方随后可以安全清零自己那份，不会把已存的值一起抹掉
        this.set(MEMORY_SECRET_KEYS.tenantDek, Buffer.from(dek))
    }

    clearTenantDek(): void {
        this.delete(MEMORY_SECRET_KEYS.tenantDek)
    }

    // ---------- 生命周期 ----------

    clearAll(): void {
        this.clear()
    }
}

/** 已登记的通用键名。导出供宿主自检与测试断言用 */
export const MEMORY_SECRET_KNOWN_KEYS = KNOWN_KEYS

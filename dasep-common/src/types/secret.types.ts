/**
 * 机密与凭据存储契约（契约层，只写类型，无实现）。
 *
 * 口径见 docs/dasep/crypto.zh.md §6「与认证凭证的处置区分」。
 *
 * 三类机密，处置**刻意不同**：
 *
 *   | 对象          | 存放                | 理由                                    |
 *   |---------------|---------------------|-----------------------------------------|
 *   | 租户 DEK      | 仅内存，零落盘      | 共享业务密钥，复制即扩散                |
 *   | access_token  | 仅内存，从不持久化  | 短生命周期，凭据不该有 at-rest 副本     |
 *   | refresh_token | OS 钥匙串           | 价值全在"你不用它的时候"               |
 *
 * 具体实现位于 `dasep-storage`（MemorySecretStore / KeychainRefreshTokenStore）。
 * 插件只依赖这里的类型，实例由宿主注入；插件禁止直接 import `dasep-storage`。
 */

/** 内存机密存储的通用键名。具名读写方法内部走的就是这些键。 */
export const MEMORY_SECRET_KEYS = {
    /** 访问令牌，短生命周期 */
    accessToken: 'access_token',
    /** 租户数据密钥，32 字节；每次启动桌面版向云端取一次后只在内存 */
    tenantDek: 'tenant_dek',
} as const

/** {@link MEMORY_SECRET_KEYS} 的键名联合类型 */
export type MemorySecretKey = (typeof MEMORY_SECRET_KEYS)[keyof typeof MEMORY_SECRET_KEYS]

/**
 * 内存机密存储。**进程退出即消失，不产生任何 at-rest 副本。**
 *
 * 分两层 API：
 * - 通用读写（`get` / `set` / …）：供后续"同样不落盘"的东西复用，本类就是它们的统一落点。
 * - 具名读写（`getAccessToken` / `setTenantDek` …）：带类型与取值校验，**业务代码优先用这层**。
 *
 * 方法刻意是**同步**的：纯内存操作没有 IO，`async` 只会凭空多一层 Promise
 * 且掩盖"写入已在返回前完成"这个事实（对比 {@link ILogSink.write} 同样同步）。
 */
export interface IMemorySecretStore {
    // ---------- 通用读写 ----------

    /** 读任意键；未设置返回 undefined */
    get<T = unknown>(key: string): T | undefined
    /** 写任意键，覆盖同名旧值 */
    set(key: string, value: unknown): void
    /** 键是否存在且值不为 undefined */
    has(key: string): boolean
    /** 删键；返回是否删掉了东西 */
    delete(key: string): boolean
    /** 当前已设置的键名清单（不含值） */
    keys(): string[]
    /** 清空全部内存机密 */
    clear(): void

    // ---------- access_token ----------

    /** 取访问令牌；未登录返回 undefined */
    getAccessToken(): string | undefined
    /** 写访问令牌。空串视为清除，避免"空串"被当成有效令牌发出去 */
    setAccessToken(token: string): void
    /** 清掉访问令牌（登出） */
    clearAccessToken(): void

    // ---------- 租户 DEK ----------

    /**
     * 取本租户 DEK；本次进程尚未从云端取到则 undefined。
     * 返回的是**内部副本**，调用方随意改写都不会影响已存的值。
     */
    getTenantDek(): Buffer | undefined
    /**
     * 写本租户 DEK。必须是 32 字节（AES-256），否则抛错。
     * 内部**拷贝一份**，调用方随后可以安全清零自己的那份。
     */
    setTenantDek(dek: Uint8Array): void
    /** 清掉租户 DEK（登出、租户切换、密钥轮换后） */
    clearTenantDek(): void

    /**
     * 登出 / 进程收尾：一次清空全部。
     * 登出**必须**调它，否则换个账号登录时上一位用户的 DEK 和 token 会留在内存里。
     */
    clearAll(): void
}

/** 钥匙串操作失败的原因分类 */
export type KeychainErrorCode =
    /** 当前平台/环境没有可用的钥匙串后端。**不允许降级为文件，必须让调用方显式决定** */
    | 'KEYCHAIN_UNAVAILABLE'
    /** 从钥匙串读失败（后端存在但调用出错） */
    | 'KEYCHAIN_READ_FAILED'
    /** 往钥匙串写失败 */
    | 'KEYCHAIN_WRITE_FAILED'
    /** 从钥匙串删失败 */
    | 'KEYCHAIN_DELETE_FAILED'

/** 钥匙串操作失败时抛出的错误 */
export class KeychainError extends Error {
    readonly code: KeychainErrorCode
    /** 触发失败的后端名，便于排查是哪个平台实现出的问题 */
    readonly backend: string

    constructor(code: KeychainErrorCode, message: string, backend = 'unknown') {
        super(message)
        this.name = 'KeychainError'
        this.code = code
        this.backend = backend
    }
}

/**
 * 钥匙串后端 —— 与操作系统钥匙串对话的**内部通道**。
 *
 * ⚠️ 这层是通用的（service + account 任意组合），**只为实现下面的
 * {@link IKeychainRefreshTokenStore} 与便于测试注入而存在**。
 * 业务代码不要直接用它当通用机密库：一旦这样用，refresh_token 的
 * 处置口径（§6「与认证凭证的处置区分」）就形同虚设了。
 *
 * 实现位于 `dasep-storage/src/secret/keychain-cli-backend.ts`（macOS `security` /
 * Linux `secret-tool` / Windows DPAPI）。库选型仍待定，见 CHECKLIST。
 */
export interface IKeychainBackend {
    /** 后端标识，如 `macos-security` / `linux-secret-tool` / `windows-dpapi` */
    readonly name: string
    /** 后端在当前平台/环境是否真的可用（不抛错，只回答能不能用） */
    isAvailable(): boolean
    /** 读；不存在返回 undefined */
    read(service: string, account: string): Promise<string | undefined>
    /** 写（存在则覆盖） */
    write(service: string, account: string, secret: string): Promise<void>
    /** 删；不存在视为成功（幂等） */
    remove(service: string, account: string): Promise<void>
}

/**
 * 钥匙串上的 refresh_token 存储。
 *
 * **只暴露 refresh_token 的读写**，刻意不提供通用接口——
 * 钥匙串在本方案里只服务这一个用途（crypto.zh.md §6）。
 *
 * 为什么它和 DEK / access_token 分开放钥匙串：refresh_token 的价值**全部在
 * "你不用它的时候"**。落盘成明文文件意味着攻击者拷走磁盘就能在你登出之后
 * 继续冒充你。DEK 则相反——客户端每次启动重取，压根不需要 at-rest 副本。
 */
export interface IKeychainRefreshTokenStore {
    /** 当前生效的后端名；不可用时为 `unavailable` */
    readonly backendName: string
    /** 钥匙串是否可用。**不可用时不得静默降级**，由调用方决定报错还是换策略 */
    isAvailable(): boolean

    /** 取 refresh_token；未登录返回 undefined */
    getRefreshToken(): Promise<string | undefined>
    /** 写 refresh_token。空串视为清除 */
    setRefreshToken(token: string): Promise<void>
    /** 清掉 refresh_token（登出）。不存在视为成功 */
    clearRefreshToken(): Promise<void>
}

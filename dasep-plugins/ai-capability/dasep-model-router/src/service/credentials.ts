/**
 * 内存优先的 `ctx.dasepCredentials` 提供者（方案①：包住 credentials-local，内存层置于托管源之上）。
 *
 * 核心思想（对应 docs/dasep/dsh-capability.zh.md §2.8.1「未决」——已定为方案①）：
 *  - DSH 全仓无 embedding / rerank 模型类型，三类模型的权威副本只驻 dasep 内存
 *    （`ctx.dasepModels` → {@link DasepModelRegistry}，含明文 Key）；
 *  - LLM 的**非机密**路由档案落 DSH settings（见 project.ts），`apiKeyEnv` 填标记串
 *    （`cloudKeyMarker(modelId)`，形如 `DASEP_CLOUD_LLM_<id>`）；
 *  - 真 Key **绝不落盘**：`apiKeyEnv` 是 DSH 自带的「配置只带引用、密钥每请求现取」，
 *    本 provider 的 {@link resolve} 在每次调用时把标记串解析成内存里的真 Key 注入；
 *  - 云端统管 Key 的引用名由 {@link isCloudManagedRef} 判别：命中走内存层；
 *    否则（用户自配 Key，引用名形如 `DEEPSEEK_API_KEY`，见 {@link deriveKeyRef}）
 *    原样委托给 credentials-local。
 *
 * 铁律（遵守）：
 *  - **DSH 源码一律不动**：只依赖 DSH 预留的注入面（官方注册名 `credentials` 服务 +
 *    `CredentialProvider` 抽象类），不修改 vendored `@deepseek-ai/*`，不写回
 *    `$DSH_HOME/.credentials.yaml`（L-6）。我们自己的引用统一 `ctx.dasepCredentials`
 *    （DSH 官方 `credentials` 经 service-bridge 桥接）。
 *  - **明文只在内存**：`memory`（{@link IMemorySecretStore}）里的真 Key 进程退出即消失，
 *    {@link dispose} 可主动清空。
 *  - **内存层只读**：云端统管 ref 的 set/unset 一律拒绝，唯一写入口是
 *    {@link syncFromRegistry}（随登记表重建），符合 DSH「写被只读源遮蔽时拒绝」的语义。
 */

import {
    type DasepModelRegistry,
    type DshCredentialService,
    type IMemorySecretStore,
    cloudKeyMarker,
    isCloudManagedRef,
} from '@dasep-ai/common'

/** 内存层源标记，供 describe() / resolve() 返回给配置面识别「这条来自云端统管」。 */
export const MEMORY_SOURCE = 'dasep-memory'

/** resolve 的返回形态（对齐 DSH `ResolvedCredential` 的结构）。 */
export interface ResolvedSecret {
    value: string
    source: string
}

/**
 * DSH 记录半（credential record）的最小结构网关。
 *
 * 云端统管 Key 走**引用半**（`CredentialRef`），与记录半无关；记录半原样透传给委托，
 * 这样把本 provider 挂成 `credentials` 服务时不会影响其它插件（connector 等）对记录的
 * 读写。类型用不透明 shape，避免把 DSH 类型包引入 dasep 侧。
 */
export interface CredentialRecordGateway {
    readRecord?(key: string): Promise<unknown | undefined>
    describeRecord?(key: string): Promise<unknown | undefined>
    listRecords?(): Promise<readonly unknown[]>
    modifyRecord?(key: string, mutate: (current: unknown) => Promise<unknown | undefined>): Promise<unknown | undefined>
    deleteRecord?(key: string): Promise<void>
}

/** 委托源：`DshCredentialService` 的引用半 + 可选携带 DSH 记录半。 */
export type CredentialDelegate = DshCredentialService & Partial<CredentialRecordGateway>

export class MemoryFirstCredentialProvider implements DshCredentialService {
    private readonly delegate: CredentialDelegate
    private readonly memory: IMemorySecretStore

    constructor(delegate: CredentialDelegate, memory: IMemorySecretStore) {
        this.delegate = delegate
        this.memory = memory
    }

    /**
     * 按当前登记表重建内存层：**三类模型**每个条目 → 标记串 → 明文 Key；清掉已下线的云端 Key。
     *
     * 三类都要进内存层：LLM 由 DSH 侧每请求 `credentials.resolve(apiKeyEnv)` 取；
     * Embedding / Rerank 由 dasep 自己的 RAG 链路按同一条标记串取（DSH 不参与），
     * 但**解析入口同为本 provider**——只登记 LLM 会让企业 embedding / rerank 取不到 Key。
     */
    syncFromRegistry(registry: DasepModelRegistry): void {
        const desired = new Set<string>()
        for (const profile of registry.list()) {
            const ref = cloudKeyMarker(profile.modelId)
            desired.add(ref)
            this.memory.set(ref, profile.apiKey)
        }
        // 清掉不再由登记表背书的云端标记，避免陈旧 Key 长期驻留内存。
        for (const key of this.memory.keys()) {
            if (isCloudManagedRef(key) && !desired.has(key)) {
                this.memory.delete(key)
            }
        }
    }

    /**
     * 每次调用解析、不跨操作缓存——正是 DSH「改了凭据下一次操作就生效」的语义。
     * 云端统管 ref → 内存层真 Key；否则委托 credentials-local。
     */
    async resolve(ref: string): Promise<ResolvedSecret | undefined> {
        if (isCloudManagedRef(ref)) {
            const value = this.memory.get<string>(ref)
            return value === undefined ? undefined : { value, source: MEMORY_SOURCE }
        }
        return this.delegate.resolve ? await this.delegate.resolve(ref) : undefined
    }

    /** 描述引用（不取值）：云端统管只读；用户自配委托。 */
    async describe(ref: string): Promise<{ configured: boolean; writable: boolean; source?: string } | undefined> {
        if (isCloudManagedRef(ref)) {
            const configured = this.memory.has(ref)
            return configured ? { configured, writable: false, source: MEMORY_SOURCE } : { configured, writable: false }
        }
        return this.delegate.describe ? await this.delegate.describe(ref) : undefined
    }

    /** 存：云端统管 ref 是只读内存层，拒绝写入；用户自配委托（落本地凭据存储）。 */
    async set(ref: string, value: string): Promise<void> {
        if (isCloudManagedRef(ref)) {
            throw new Error(`cloud-managed credential ref "${ref}" is read-only; write is owned by syncFromRegistry()`)
        }
        return this.delegate.set(ref, value)
    }

    /** 删：云端统管 ref 只读，拒绝删除（同步由 syncFromRegistry 重建）；用户自配委托。 */
    async unset(ref: string): Promise<void> {
        if (isCloudManagedRef(ref)) {
            throw new Error(`cloud-managed credential ref "${ref}" is read-only`)
        }
        return this.delegate.unset(ref)
    }

    /* —— 记录半：原样透传委托（与云端 Key 无关，不经过内存层）—— */

    readRecord(key: string): Promise<unknown | undefined> {
        return this.delegate.readRecord ? this.delegate.readRecord(key) : Promise.resolve(undefined)
    }

    describeRecord(key: string): Promise<unknown | undefined> {
        return this.delegate.describeRecord ? this.delegate.describeRecord(key) : Promise.resolve(undefined)
    }

    listRecords(): Promise<readonly unknown[]> {
        return this.delegate.listRecords ? this.delegate.listRecords() : Promise.resolve([])
    }

    modifyRecord(key: string, mutate: (current: unknown) => Promise<unknown | undefined>): Promise<unknown | undefined> {
        return this.delegate.modifyRecord ? this.delegate.modifyRecord(key, mutate) : Promise.resolve(undefined)
    }

    deleteRecord(key: string): Promise<void> {
        return this.delegate.deleteRecord ? this.delegate.deleteRecord(key) : Promise.resolve(undefined)
    }

    /** 卸载 / 进程收尾：清空内存明文。 */
    dispose(): void {
        this.memory.clear()
    }
}

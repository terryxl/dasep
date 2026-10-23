/**
 * InactiveVectorStore —— **未开通云端存储时的云端句柄**。
 *
 * ## 存在的理由
 *
 * 「本地与云端并存」意味着云端这一路**大多数时候都存在**（SaaS 形态），
 * 但在**单机版 / 没有租户 / 用户没买云端存储**时不存在。
 *
 * 两种处理方式：
 *  1. `cloud` 字段给 `undefined` → 每个调用点都要写 `if (cloud)`，
 *     而这类判空会散落进摄取链与检索链，越写越多，且**漏一处就是运行期报错**。
 *  2. 给一个**空操作句柄** → 调用方代码本地/云端**完全同构**，
 *     不需要任何判空；不存在的云端表现为「写入 0 条、检索恒空」。
 *
 * 选 2。但**绝不静默**：这个句柄的 `capabilities.active === false`，
 * 状态面必须把它显式展示（`store-vector.zh.md §7` 绝不静默降级）。
 * 用户能看到「云端存储：未开通，本地文档不会上云」，
 * 而不是困惑于「为什么我配了云端但数据没进去」。
 *
 * ## 为什么写入返回成功而不是报错
 *
 * 报错会把「单机版没买云端」这个**正常的部署形态**，变成一次需要业务代码
 * 处理的异常。若调用方因此 catch 后重试或降级入库，行为就不可预期了。
 * 返回 `{ written: 0, failed: [] }` 表示「这次没写进去，也不是错」，
 * 配合 `capabilities.active === false` 已经足够可观测。
 */

import {
    type IVectorStore,
    type VectorHit,
    type VectorQuery,
    type VectorRecord,
    type VectorStoreCapabilities,
    type VectorUpsertResult,
} from '@dasep-ai/common'

export interface InactiveVectorStoreOptions {
    collection: string
    dimensions: number
    /** 未开通的原因，用于状态面显示。如「未登录」「未开通云端存储」 */
    reason?: string
}

export class InactiveVectorStore implements IVectorStore {
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    private readonly reason: string
    private closed = false

    constructor(opt: InactiveVectorStoreOptions) {
        this.collection = opt.collection
        this.reason = opt.reason ?? '未开通云端存储'
        this.capabilities = {
            side: 'cloud' as const,
            engine: 'inactive' as const,
            // 关键标志：调用方与状态面据此知道这一路是空的
            active: false,
            annIndex: false,
            keywordRecall: false,
            fusion: 'none',
            dimensions: opt.dimensions,
            describe: () =>
                `云端存储**未开通**（${this.reason}）：写入不生效、检索恒为空；` +
                '本地存储不受影响',
        }
    }

    /** 幂等，且**不需要** open 就能用——它没有资源要开。 */
    async open(): Promise<void> {}

    async upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult> {
        // written:0 + failed:[] = 「没写进去，但不是错」
        void records
        return { written: 0, failed: [] }
    }

    async query(q: VectorQuery): Promise<VectorHit[]> {
        void q
        return []
    }

    async delete(ids: readonly string[]): Promise<number> {
        void ids
        return 0
    }

    async get(ids: readonly string[]): Promise<VectorRecord[]> {
        void ids
        return []
    }

    async close(): Promise<void> {
        this.closed = true
    }

    /** 供状态面/日志判断是否已关闭（不在 {@link IVectorStore} 契约内） */
    get isClosed(): boolean {
        return this.closed
    }
}

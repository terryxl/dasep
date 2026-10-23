/**
 * DasepVectors —— 注入 `ctx.dasepVectors` 的聚合实现。
 *
 * 组成：**本地句柄 + 云端句柄 + 聚合检索**。三者都不是可选项：
 * 本地必然可用，云端在未开通时是 {@link InactiveVectorStore} 空实现，
 * 所以调用方不需要任何判空就能同时用（或只用其中一个）。
 *
 * 聚合检索是**应用层融合**（`capabilities.fusion === 'app'`）：
 * 两路各查一次 → 标来源 → 同 id 取更高分 → 降序截断。
 * 两路的分数尺度由契约统一成「相似度 0–1，越大越像」，合并才有意义。
 */

import {
    DEFAULT_VECTOR_CONFIG,
    type IDasepVectors,
    type IVectorStore,
    type VectorHit,
    type VectorQuery,
} from '@dasep-ai/common'

export interface DasepVectorsOptions {
    local: IVectorStore
    /** 未开通云端时传 {@link InactiveVectorStore}，不传则视为未开通 */
    cloud?: IVectorStore | undefined
    /** 聚合检索默认返回条数。缺省 10（与 app.json 的 vector.defaultLimit 默认一致） */
    defaultLimit?: number
}

export class DasepVectors implements IDasepVectors {
    readonly local: IVectorStore
    readonly cloud: IVectorStore
    private readonly defaultLimit: number

    constructor(opt: DasepVectorsOptions) {
        this.local = opt.local
        this.cloud = opt.cloud ?? opt.local
        this.defaultLimit = opt.defaultLimit ?? DEFAULT_VECTOR_CONFIG.defaultLimit
    }

    /**
     * 聚合检索。
     *
     * 用 `allSettled` 而非 `all`：一路后端挂掉不该让整次检索失败——
     * 与 {@link IVectorStore.query} 「永不抛错」的契约保持一致。
     * 最坏结果是少一路结果，调用方从 {@link VectorHit.source} 能看出来。
     */
    async query(q: VectorQuery, opt?: { targets?: readonly ('local' | 'cloud')[] }): Promise<VectorHit[]> {
        const targets = opt?.targets ?? ['local', 'cloud']
        const wanted = new Set(targets)

        // 未开通的云端不参与查询：省一次注定返回空的调用
        const jobs: Array<Promise<VectorHit[]>> = []
        if (wanted.has('local')) jobs.push(this.run('local', q))
        if (wanted.has('cloud') && this.cloud.capabilities.active) jobs.push(this.run('cloud', q))

        const settled = await Promise.allSettled(jobs)
        const merged = new Map<string, VectorHit>()
        for (const s of settled) {
            if (s.status !== 'fulfilled') continue
            for (const h of s.value) {
                // 同 id 两条（本地与云端各有）取更高分那条，**不丢弃**——
                // 本地是私有副本、云端是共享副本，分数不同是正常的
                const seen = merged.get(h.id)
                if (!seen || h.score > seen.score) merged.set(h.id, h)
            }
        }
        const out = [...merged.values()].sort(
            (a, b) => b.score - a.score || (a.id < b.id ? -1 : 1),
        )
        // limit 是归并后的最终条数
        return out.slice(0, q.limit ?? this.defaultLimit)
    }

    /** 单路查询。契约上 query 不抛错，这里也不额外处理。 */
    private async run(source: 'local' | 'cloud', q: VectorQuery): Promise<VectorHit[]> {
        const store = source === 'local' ? this.local : this.cloud
        const hits = await store.query(q)
        return hits.map((h) => ({ ...h, source }))
    }

    describeBackends(): readonly { side: 'local' | 'cloud'; engine: string; active: boolean }[] {
        return [
            {
                side: 'local',
                engine: this.local.capabilities.engine,
                active: this.local.capabilities.active,
            },
            {
                side: 'cloud',
                engine: this.cloud.capabilities.engine,
                active: this.cloud.capabilities.active,
            },
        ]
    }

    /** 关两路。云端与本地是同一实例时（退化情形）只关一次。 */
    async close(): Promise<void> {
        await this.local.close()
        if (this.cloud !== this.local) await this.cloud.close()
    }
}

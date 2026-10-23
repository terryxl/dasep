/**
 * MemoryVectorStore —— 内存实现。
 *
 * 两个生产消费方：
 * 1. **云端 mock 模式**——`CloudVectorStore({ mock: true })` 的实际执行体，
 *    使云端后端在未接真云时也能跑通全链路（见 docs/dasep/SAAS-API.zh.md）。
 * 2. **契约一致性测试**——`tests/vector-store.test.ts` 把同一套断言打在四个后端上，
 *    用来暴露「某个后端偷偷不遵守契约」的情况（比如忘了把距离转成相似度）。
 *
 * 没有生产消费方时它是纯测试脚手架；但云端 mock 让它有了第一个，
 * 所以这个文件留得住。
 */

import {
    DEFAULT_VECTOR_CONFIG,
    getSession,
    scopeOf,
    type IVectorStore,
    type VectorHit,
    type VectorQuery,
    type VectorRecord,
    type VectorScope,
    type VectorStoreCapabilities,
    type VectorUpsertResult,
} from '@dasep-ai/common'
import { assertDims, cosineSimilarity, matchFilter } from './vector-util.ts'

export interface MemoryVectorStoreOptions {
    collection: string
    dimensions: number
    /** 单次查询默认返回条数。缺省取 `config/app.json` 的 `vector.defaultLimit` */
    defaultLimit?: number
    /**
     * 归属哪一侧。默认 `local`。
     * 作**云端 mock** 时由 {@link CloudVectorStore} 传 `cloud`，
     * 否则状态面会把云端 mock 显示成「个人库」。
     */
    side?: 'local' | 'cloud'
    /** 模拟「云端有关键词召回」；默认 false */
    keywordRecall?: boolean
    /** 模拟后端故障，用于验证「query 永不抛错」这条契约 */
    failNext?: boolean
}

export class MemoryVectorStore implements IVectorStore {
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    private readonly dims: number
    private readonly defaultLimit: number
    /** 键含 scope，同 id 在不同商户/部门下是不同条目——与 sqlite 的主键语义一致 */
    private readonly rows = new Map<string, VectorRecord>()
    private opened = false
    /** 置位后所有读写返回失败，用于验证上层不因后端挂掉而崩 */
    private failing = false

    constructor(opt: MemoryVectorStoreOptions) {
        this.collection = opt.collection
        this.dims = opt.dimensions
        // 内存实现是测试/云端 mock 脚手架；默认返回条数由注入的 defaultLimit 决定，
        // 未注入时取 10（与 app.json 的 vector.defaultLimit 默认一致）。
        this.defaultLimit = opt.defaultLimit ?? DEFAULT_VECTOR_CONFIG.defaultLimit
        if (opt.failNext) this.failing = true
        const keyword = opt.keywordRecall ?? false
        this.capabilities = {
            // 内存实现只作云端 mock 与测试替身，如实自称 memory——
            // 别让它冒充云端，否则状态面上分不清「真在用云端」与「云端还没接」
            side: opt.side ?? ('local' as const),
            engine: 'memory' as const,
            active: true,
            // 内存实现是线性扫描，如实声明 false——别让调用方以为它有索引
            annIndex: false,
            keywordRecall: keyword,
            fusion: 'none',
            dimensions: opt.dimensions,
            describe: () =>
                `内存后端（线性扫描），维度 ${opt.dimensions}` +
                (keyword ? '' : '，**无关键词召回**——检索链将跳过 BM25 段'),
        }
    }

    async open(): Promise<void> {
        this.opened = true
    }

    private assertOpen(): void {
        if (!this.opened) throw new Error(`[vector] 未 open: ${this.collection}`)
        if (this.failing) throw new Error(`[vector] 后端不可用（模拟故障）: ${this.collection}`)
    }

    /**
     * 当前归属分区。**每次操作时从登录态取**，不缓存。
     *
     * 不缓存是刻意的：登出/换账号后立刻生效，且不留「过期副本」这种隐患。
     * 代价是每次调用多一次对象构造——与一次余弦计算比可以忽略。
     */
    private scope(): VectorScope {
        return scopeOf(getSession())
    }

    /** 归属参与寻址：同 id 在不同身份下是不同条目 */
    private keyOf(id: string): string {
        return `${this.prefix()}${id}`
    }

    private prefix(): string {
        const s = this.scope()
        return `${s.merchantId}/${s.departmentId}/${this.collection}/`
    }

    async upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult> {
        this.assertOpen()
        const failed: { id: string; reason: string }[] = []
        let written = 0
        for (const r of records) {
            try {
                assertDims(r.vector, this.dims, r.id)
                this.rows.set(this.keyOf(r.id), {
                    id: r.id,
                    vector: Float32Array.from(r.vector),
                    ...(r.text === undefined ? {} : { text: r.text }),
                    ...(r.metadata === undefined ? {} : { metadata: { ...r.metadata } }),
                })
                written++
            } catch (err) {
                // 逐条收集失败而非整体抛：一个坏条目不该让整批入库回滚
                failed.push({ id: r.id, reason: (err as Error).message })
            }
        }
        return { written, failed }
    }

    async query(q: VectorQuery): Promise<VectorHit[]> {
        this.assertOpen()
        const limit = q.limit ?? this.defaultLimit
        const hits: VectorHit[] = []
        for (const [key, r] of this.rows) {
            if (!key.startsWith(this.prefix())) continue
            if (!matchFilter(r.metadata, q.filter)) continue
            const score = cosineSimilarity(q.vector, r.vector)
            if (q.minScore !== undefined && score < q.minScore) continue
            hits.push({
                id: r.id,
                score,
                ...(r.text === undefined ? {} : { text: r.text }),
                ...(r.metadata === undefined ? {} : { metadata: r.metadata }),
            })
        }
        // 先按分数降序，再截断；同分用 id 兜底排序，保证结果稳定可测
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        return hits.slice(0, limit)
    }

    async delete(ids: readonly string[]): Promise<number> {
        this.assertOpen()
        let n = 0
        for (const id of ids) if (this.rows.delete(this.keyOf(id))) n++
        return n
    }

    async get(ids: readonly string[]): Promise<VectorRecord[]> {
        this.assertOpen()
        const out: VectorRecord[] = []
        for (const id of ids) {
            const r = this.rows.get(this.keyOf(id))
            if (r) out.push({ ...r, vector: Array.from(r.vector) })
        }
        return out
    }

    async close(): Promise<void> {
        this.opened = false
        this.rows.clear()
    }
}

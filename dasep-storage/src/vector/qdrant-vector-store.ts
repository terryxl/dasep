/**
 * QdrantVectorStore —— Qdrant 后端（HTTP/REST）。
 *
 * ## ⚠️ 这不是进程内实现
 *
 * Qdrant 是**服务端**。Qdrant Edge（进程内路线）官方只提供 Python 绑定和 Rust crate，
 * **没有 Node 绑定**，所以 Node 侧只能走 REST 连一个跑着的 Qdrant。
 * 这与文档「桌面端一键安装、用户零参与」有张力，故 Qdrant 被设计成
 * **可选加速项**：配了 URL 且探活成功才用，否则由工厂降级到 sqlite-vec
 * （见 `./factory.ts`）。文档 §3.5.1 的偏离回填在 `docs/dasep/store-vector.zh.md`。
 *
 * ## 为什么不用 @qdrant/js-client-rest
 *
 * 它是 Qdrant 官方 SDK，但会引入 `protobufjs` / `undici` / `body-parser` 一串传递依赖，
 * 而我们只用到 5 个端点。`DasepHttpClient` 已经解决超时、abort、非 JSON 兜底与
 * 「失败不抛而返回 `ok:false`」，复用它即可。**新增 SDK 依赖前先算清这笔账。**
 *
 * 传输层可注入，故测试能打在一个真实 `node:http` 服务上，验证 URL/方法/请求体/分数归一。
 */

import {
    DEFAULT_VECTOR_CONFIG,
    DasepHttpClient,
    LOCAL_IDENTITY,
    type IVectorStore,
    type VectorFilter,
    type VectorHit,
    type VectorQuery,
    type VectorRecord,
    type VectorStoreCapabilities,
    type VectorUpsertResult,
} from '@dasep-ai/common'
import { assertDims } from './vector-util.ts'

/** Qdrant `must` 条件。故意只映射等值与 IN——与 {@link VectorFilter} 的共同子集一致。 */
type ScalarFilterValue = string | number | boolean

type QdrantCondition =
    | { key: string; match: { value: ScalarFilterValue } }
    | { key: string; match: { any: ScalarFilterValue[] } }

interface QdrantSearchResponse {
    result?: Array<{ id: string | number; score: number; payload?: Record<string, unknown> }>
}

export interface QdrantVectorStoreOptions {
    collection: string
    dimensions: number
    /** 单次查询默认返回条数。缺省取 `config/app.json` 的 `vector.defaultLimit` */
    defaultLimit?: number
    /** Qdrant 服务地址，如 `http://127.0.0.1:6333` */
    url: string
    /** API Key，Qdrant 用 `api-key` 头而非 Bearer */
    apiKey?: string
    /** 距离度量。默认 `Cosine`，与本契约的 score 语义对齐 */
    distance?: 'Cosine' | 'Dot' | 'Euclid'
    /** 注入传输层（测试用）；不给则按 url/apiKey 自建 */
    http?: DasepHttpClient
}

export class QdrantVectorStore implements IVectorStore {
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    private readonly http: DasepHttpClient
    private readonly distance: 'Cosine' | 'Dot' | 'Euclid'
    private readonly apiKey?: string
    private readonly defaultLimit: number
    private ready = false

    constructor(opt: QdrantVectorStoreOptions) {
        // 本地库不区分商户/用户（云端才带身份），物理集合名即配置里的集合名。
        this.collection = opt.collection
        this.distance = opt.distance ?? 'Cosine'
        this.apiKey = opt.apiKey
        this.defaultLimit = opt.defaultLimit ?? DEFAULT_VECTOR_CONFIG.defaultLimit
        this.capabilities = {
            side: 'local' as const,
            engine: 'qdrant' as const,
            active: true,
            annIndex: true,
            // Qdrant 只有向量，关键词召回得靠 payload 索引 + 自己排 BM25，不在本接口内
            keywordRecall: false,
            fusion: 'none',
            dimensions: opt.dimensions,
            describe: () =>
                `Qdrant 索引检索（${this.distance}），维度 ${opt.dimensions}；**无关键词召回**`,
        }
        this.http =
            opt.http ??
            new DasepHttpClient({
                baseUrl: opt.url,
                serviceToken: '',
                requestTimeout: 15000,
                // 显式用单机身份：Qdrant 是**用户自建**服务，不认 dasep 令牌体系，
                // 本地库也不区分商户/用户。
                //
                // 关键是**不能留空**——留空会让客户端去取 SaaS 登录态，
                // 于是「单机版没登录」时本地 Qdrant 的每一次请求都失败。
                // 本地后端被云端登录态卡住是错的：这两件事本来就不相干。
                identity: LOCAL_IDENTITY,
            })
    }

    /** 构造一个会带上 `api-key` 头的请求选项。无 key 时返回空头表而非缺字段。 */
    private auth(): { headers: Record<string, string> } {
        return { headers: this.apiKey ? { 'api-key': this.apiKey } : {} }
    }

    async open(): Promise<void> {
        if (this.ready) return
        // 集合不存在时 Qdrant 的 search 返回 404 而非空结果，所以必须先确保集合存在
        const res = await this.http.get(`/collections/${encodeURIComponent(this.collection)}`, this.auth())
        if (res.ok) {
            this.ready = true
            return
        }
        const created = await this.http.put(
            `/collections/${encodeURIComponent(this.collection)}`,
            { vectors: { size: this.capabilities.dimensions, distance: this.distance } },
            this.auth(),
        )
        if (!created.ok) {
            throw new Error(`[vector] Qdrant 建集合失败: status=${created.status} ${created.error ?? ''}`)
        }
        this.ready = true
    }

    async upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult> {
        const failed: { id: string; reason: string }[] = []
        const points: Array<{ id: string; vector: number[]; payload: Record<string, unknown> }> = []
        for (const r of records) {
            try {
                assertDims(r.vector, this.capabilities.dimensions, r.id)
                points.push({
                    id: r.id,
                    vector: Array.from(r.vector),
                    payload: {
                        ...(r.text === undefined ? {} : { text: r.text }),
                        ...(r.metadata ?? {}),
                    },
                })
            } catch (err) {
                failed.push({ id: r.id, reason: (err as Error).message })
            }
        }
        if (points.length === 0) return { written: 0, failed }
        // wait=true 让写入在返回前落盘，调用方 read-after-write 成立
        const res = await this.http.put(
            `/collections/${encodeURIComponent(this.collection)}/points?wait=true`,
            { points },
            this.auth(),
        )
        if (!res.ok) {
            for (const p of points) failed.push({ id: p.id, reason: `HTTP ${res.status} ${res.error ?? ''}` })
            return { written: 0, failed }
        }
        return { written: points.length, failed }
    }

    private buildFilter(filter: VectorFilter | undefined): Record<string, unknown> | undefined {
        if (!filter) return undefined
        const must: QdrantCondition[] = []
        for (const [key, want] of Object.entries(filter)) {
            if (Array.isArray(want)) {
                // 空 IN 恒不匹配；Qdrant 侧用 `match: { any: [] }` 表达即可
                must.push({ key, match: { any: [...want] as ScalarFilterValue[] } })
            } else {
                must.push({ key, match: { value: want as ScalarFilterValue } })
            }
        }
        return must.length === 0 ? undefined : { must }
    }

    async query(q: VectorQuery): Promise<VectorHit[]> {
        assertDims(q.vector, this.capabilities.dimensions, 'query')
        const limit = q.limit ?? this.defaultLimit
        const res = await this.http.post<QdrantSearchResponse>(
            `/collections/${encodeURIComponent(this.collection)}/points/search`,
            {
                vector: Array.from(q.vector),
                limit,
                with_payload: true,
                ...(this.buildFilter(q.filter) ? { filter: this.buildFilter(q.filter) } : {}),
                // Qdrant 的 score 语义随 distance 变：Cosine/Dot 越大越像，Euclid 越小越像。
                // 统一在这里翻成「越大越像」，别让差异漏到上层。
                ...(this.distance === 'Euclid' ? { score_threshold: q.minScore } : {}),
            },
            this.auth(),
        )
        if (!res.ok || !res.data?.result) return []
        const hits: VectorHit[] = []
        for (const r of res.data.result) {
            const score = this.distance === 'Euclid' ? 1 / (1 + r.score) : r.score
            if (this.distance !== 'Euclid' && q.minScore !== undefined && score < q.minScore) continue
            const { text, ...metadata } = (r.payload ?? {}) as Record<string, unknown>
            hits.push({
                id: String(r.id),
                score: Math.min(1, Math.max(0, score)),
                ...(typeof text === 'string' ? { text } : {}),
                ...(Object.keys(metadata).length > 0 ? { metadata: metadata as never } : {}),
            })
        }
        // 自己排一遍，不信后端的顺序：契约承诺「按 score 降序」，
        // 而 Qdrant 在距离度量切换、量化配置或未来 API 变化时都可能改变返回顺序。
        // 信后端就等于把排序保证寄托在别人的实现细节上。
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        return hits
    }

    async delete(ids: readonly string[]): Promise<number> {
        if (ids.length === 0) return 0
        const res = await this.http.post(
            `/collections/${encodeURIComponent(this.collection)}/points/delete`,
            { points: [...ids] },
            this.auth(),
        )
        return res.ok ? ids.length : 0
    }

    async get(ids: readonly string[]): Promise<VectorRecord[]> {
        if (ids.length === 0) return []
        const res = await this.http.post<{ result?: Array<{ id: string | number; vector?: number[]; payload?: Record<string, unknown> }> }>(
            `/collections/${encodeURIComponent(this.collection)}/points`,
            { ids: [...ids], with_payload: true, with_vector: true },
            this.auth(),
        )
        if (!res.ok || !res.data?.result) return []
        return res.data.result.map(r => {
            const { text, ...metadata } = (r.payload ?? {}) as Record<string, unknown>
            return {
                id: String(r.id),
                vector: r.vector ?? [],
                ...(typeof text === 'string' ? { text } : {}),
                ...(Object.keys(metadata).length > 0 ? { metadata: metadata as never } : {}),
            }
        })
    }

    async close(): Promise<void> {
        this.ready = false
    }
}

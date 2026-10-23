/**
 * CloudVectorStore —— 云端向量后端。
 *
 * 端点见 `dasep-common/src/constants/api-paths.ts` 的 `PATH_VECTOR`。
 * ⚠️ `docs/dasep/SAAS-API.zh.md` 当前为空，路径是**占位约定**，接入前须与云端核对。
 *
 * ## `mock` 模式
 *
 * `mock: true` 时不发任何请求，委托给 {@link MemoryVectorStore}。
 * 目的是让上层（摄取链、检索链、插件）在云端未上线时就能跑通全链路并写测试，
 * 而不是对着 404 调试。**mock 模式的数据不持久、跨进程不保留**，
 * 所以只适用于开发与测试；生产路径的每个方法仍走真实 HTTP。
 *
 * 能力声明上，云端**可能**有关键词召回（云端后端自由度更大），
 * 故 `keywordRecall` 可配——但默认 `false` 而非 `true`：
 * 上层按「有」去组 BM25 段而云端实际没有，是比反过来更难排查的错。
 */

import {
    DEFAULT_VECTOR_CONFIG,
    DasepHttpClient,
    PATH_VECTOR,
    type IVectorStore,
    type VectorHit,
    type VectorQuery,
    type VectorRecord,
    type VectorStoreCapabilities,
    type VectorUpsertResult,
} from '@dasep-ai/common'
import { MemoryVectorStore } from './memory-vector-store.ts'

/** 云端返回的命中。分数约定与本地一致：越大越像，0–1。 */
interface CloudSearchResponse {
    hits?: Array<{ id: string; score: number; text?: string; metadata?: Record<string, string | number | boolean> }>
}

export interface CloudVectorStoreOptions {
    collection: string
    dimensions: number
    /** 单次查询默认返回条数。缺省取 `config/app.json` 的 `vector.defaultLimit` */
    defaultLimit?: number
    /** SaaS 控制面地址 */
    endpoint: string
    /** 服务令牌 */
    serviceToken: string
    requestTimeout?: number
    /** 云端是否支持关键词召回。默认 false（宁可少报能力，勿多报） */
    keywordRecall?: boolean
    /** mock 模式：本地内存替身，不发请求。开发与测试用 */
    mock?: boolean
    /** 请求摘要密钥（64 位 hex）。向量接口免签，故默认不传 */
    requestMacKey?: string
    /** 注入传输层（测试用） */
    http?: DasepHttpClient
    /** 探活失败时的回调。默认静默——query 永不抛错是契约 */
    onUnavailable?: (reason: string) => void
}

export class CloudVectorStore implements IVectorStore {
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    private readonly http: DasepHttpClient | undefined
    private readonly mock: MemoryVectorStore | undefined
    private readonly onUnavailable: (reason: string) => void
    private readonly defaultLimit: number

    constructor(opt: CloudVectorStoreOptions) {
        this.collection = opt.collection
        // 云端默认返回条数由注入的 defaultLimit 决定，未注入时取 10。
        this.defaultLimit = opt.defaultLimit ?? DEFAULT_VECTOR_CONFIG.defaultLimit
        const keyword = opt.keywordRecall ?? false
        this.onUnavailable = opt.onUnavailable ?? (() => {})
        this.capabilities = {
            side: 'cloud' as const,
            engine: 'cloud' as const,
            active: true,
            annIndex: true,
            keywordRecall: keyword,
            fusion: keyword ? 'native' : 'none',
            dimensions: opt.dimensions,
            describe: () =>
                (opt.mock ? '云端 mock（内存替身，数据不持久）' : '云端向量库') +
                `，维度 ${opt.dimensions}` +
                (keyword ? '，含关键词召回' : '，**无关键词召回**'),
        }
        if (opt.mock) {
            this.mock = new MemoryVectorStore({
                collection: opt.collection,
                dimensions: opt.dimensions,
                defaultLimit: this.defaultLimit,
                // mock 顶替的是云端那一侧，状态面必须如实显示
                side: 'cloud',
                keywordRecall: keyword,
            })
            this.http = undefined
        } else {
            this.mock = undefined
            this.http =
                opt.http ??
                new DasepHttpClient({
                    baseUrl: opt.endpoint,
                    serviceToken: opt.serviceToken,
                    requestTimeout: opt.requestTimeout ?? 15000,
                    // 不传 identity：每次请求从登录态取当前身份。
                    // 向量接口免签，故默认不带 mac 密钥；
                    // 仍透传是为了将来把向量接口移出豁免时无需改这里。
                    ...(opt.requestMacKey === undefined ? {} : { requestMacKey: opt.requestMacKey }),
                })
        }
    }

    private client(): DasepHttpClient {
        if (!this.http) throw new Error('[vector] CloudVectorStore 处于 mock 模式，不该走到 HTTP')
        return this.http
    }

    async open(): Promise<void> {
        if (this.mock) return this.mock.open()
        // scope 由 DasepHttpClient 统一附加，这里只管业务字段
        const res = await this.client().post(PATH_VECTOR.create(this.collection), {
            dimensions: this.capabilities.dimensions,
        })
        if (!res.ok && res.status !== 409) {
            // 409 = 集合已存在，属正常；其余才是真失败
            this.onUnavailable(`建集合失败 status=${res.status} ${res.error ?? ''}`)
        }
    }

    async upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult> {
        if (this.mock) return this.mock.upsert(records)
        const res = await this.client().post<{ written?: number }>(PATH_VECTOR.upsert(this.collection), {
            points: records.map(r => ({
                id: r.id,
                vector: Array.from(r.vector),
                ...(r.text === undefined ? {} : { text: r.text }),
                ...(r.metadata === undefined ? {} : { metadata: r.metadata }),
            })),
        })
        if (!res.ok) {
            this.onUnavailable(`写入失败 status=${res.status} ${res.error ?? ''}`)
            return {
                written: 0,
                failed: records.map(r => ({ id: r.id, reason: `HTTP ${res.status} ${res.error ?? ''}` })),
            }
        }
        return { written: res.data?.written ?? records.length, failed: [] }
    }

    async query(q: VectorQuery): Promise<VectorHit[]> {
        if (this.mock) return this.mock.query(q)
        const res = await this.client().post<CloudSearchResponse>(PATH_VECTOR.search(this.collection), {
            vector: Array.from(q.vector),
            limit: q.limit ?? this.defaultLimit,
            ...(q.filter === undefined ? {} : { filter: q.filter }),
            ...(q.minScore === undefined ? {} : { minScore: q.minScore }),
        })
        if (!res.ok || !res.data?.hits) {
            this.onUnavailable(`检索失败 status=${res.status} ${res.error ?? ''}`)
            return []
        }
        const hits: VectorHit[] = res.data.hits.map(h => ({
            id: h.id,
            score: Math.min(1, Math.max(0, h.score)),
            ...(h.text === undefined ? {} : { text: h.text }),
            ...(h.metadata === undefined ? {} : { metadata: h.metadata }),
        }))
        // 云端已排序，但契约承诺降序，自己排一遍不依赖对方实现
        hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        return hits.slice(0, q.limit ?? this.defaultLimit)
    }

    async delete(ids: readonly string[]): Promise<number> {
        if (this.mock) return this.mock.delete(ids)
        const res = await this.client().post<{ deleted?: number }>(PATH_VECTOR.delete(this.collection), {
            ids: [...ids],
        })
        if (!res.ok) {
            this.onUnavailable(`删除失败 status=${res.status} ${res.error ?? ''}`)
            return 0
        }
        return res.data?.deleted ?? ids.length
    }

    async get(ids: readonly string[]): Promise<VectorRecord[]> {
        if (this.mock) return this.mock.get(ids)
        const res = await this.client().post<{ points?: VectorRecord[] }>(PATH_VECTOR.get(this.collection), {
            ids: [...ids],
        })
        if (!res.ok) {
            this.onUnavailable(`取回失败 status=${res.status} ${res.error ?? ''}`)
            return []
        }
        return res.data?.points ?? []
    }

    async close(): Promise<void> {
        if (this.mock) return this.mock.close()
    }
}

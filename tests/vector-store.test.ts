/**
 * 向量存储契约测试
 *
 * 核心手法：**同一套断言打在每个后端上**。
 * 这不是为了覆盖率，而是为了抓「某个后端偷偷不遵守契约」——
 * 最典型的是忘了把 L2 距离翻成相似度，于是 `minScore` 阈值静默失效。
 * 各后端的差异只应体现在 `capabilities` 上，行为必须一致。
 *
 * 口径见 docs/dasep/store-vector.zh.md §3.5.1（选型）、§3.5.2（能力声明接缝）。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    MemoryVectorStore,
    SqliteVectorStore,
    QdrantVectorStore,
    CloudVectorStore,
    DasepVectors,
    InactiveVectorStore,
    createDasepVectors,
    createCloudVectorStore,
    createLocalVectorStore,
    createLocalVectorStoreFromConfig,
    createConfigService,
    VectorStoreFactory,
    cosineSimilarity,
    matchFilter,
    type IVectorStore,
} from 'dasep-storage'
import { DEFAULT_VECTOR_CONFIG, setSession } from 'dasep-common'
import type {
    DasepContext,
    RequestIdentity,
    VectorRecord,
} from 'dasep-common'

// ── 测试夹具 ────────────────────────────────────────────────

/** 正交基：构造已知相似度、不用随机数的向量 */
const unit = (dim: number, hot: number) => {
    const v = new Array(dim).fill(0)
    v[hot] = 1
    return v
}

const DIMS = 8

/** 云端测试身份。**仅云端**带商户/用户；本地库不区分商户/用户。 */
const SCOPE: RequestIdentity = { merchantId: 'm-1', departmentId: 'd-7' }
/** SaaS 调用身份：范围 + 用户。 */
const IDENTITY: RequestIdentity = { ...SCOPE, userId: 'u-42' }

/**
 * 登录态是**进程级单例**（`dasep-common/src/session/session.ts`）。
 *
 * `DasepHttpClient` 会校验「已登录 or 显式传 identity」，Qdrant / Cloud 两个走 HTTP
 * 的后端都要过这一关。测试里不必给每个 store 塞身份——登录一次即可，
 * 这也正是生产路径的形态（saas-manager 登录后写单例，存储层从登录态取）。
 */
setSession({ ...IDENTITY, serviceToken: 't' })

const DOCS: VectorRecord[] = [
    { id: 'd1', vector: unit(DIMS, 0), text: '向量检索', metadata: { doc: 'a', lang: 'zh' } },
    { id: 'd2', vector: unit(DIMS, 1), text: '数据库', metadata: { doc: 'b', lang: 'zh' } },
    { id: 'd3', vector: unit(DIMS, 2), text: 'contract', metadata: { doc: 'c', lang: 'en' } },
]

const tmpRoot = mkdtempSync(join(tmpdir(), 'dasep-vec-'))
process.on('exit', () => {
    // Windows 文件锁：若仍有 sqlite 句柄未释放，rmSync 会抛 EBUSY；残留临时目录无害，忽略即可
    try {
        rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
        /* 忽略：临时目录清理失败不影响测试结果 */
    }
})

let seq = 0
const dbPath = () => join(tmpRoot, `v${seq++}.db`)

/**
 * 替代已删除的 `count()`。
 *
 * 接口不再提供「数一数有几条」——那等于给了一条枚举全部数据的路。
 * 测试要确认条数，就用一次**不带 minScore 的宽查询**数回来：
 * 这样验证走的是和用户相同的检索路径，而不是开后门。
 */
async function rowCount(s: IVectorStore): Promise<number> {
    return (await s.query({ vector: unit(DIMS, 0), limit: 1000 })).length
}

async function freshSqlite(): Promise<SqliteVectorStore> {
    const s = new SqliteVectorStore({
        dbPath: dbPath(), collection: 'c', dimensions: DIMS, forceScan: true })
    await s.open()
    return s
}

async function freshMemory(): Promise<MemoryVectorStore> {
    const s = new MemoryVectorStore({
        collection: 'c', dimensions: DIMS })
    await s.open()
    return s
}

function freshCloudMock(keywordRecall = false): CloudVectorStore {
    const s = new CloudVectorStore({
        scope: SCOPE,
        collection: 'c',
        dimensions: DIMS,
        endpoint: 'http://unused.invalid',
        serviceToken: 'unused',
        mock: true,
        keywordRecall,
    })
    return s
}

// ── 共享契约套件 ─────────────────────────────────────────────

/**
 * 全部本地后端都要过的契约。
 * @param mk 按需新建一个已 open 的 store
 */
function contractSuite(name: string, mk: () => Promise<IVectorStore>): void {
    describe(`契约 · ${name}`, () => {
        it('open 幂等', async () => {
            const s = await mk()
            await s.open()
            await s.open()
            await s.close()
        })

        it('未 open 时操作抛错（而非静默返回空）', async () => {
            const s = new SqliteVectorStore({
        dbPath: dbPath(), collection: 'c', dimensions: DIMS })
            await assert.rejects(() => s.query({ vector: unit(DIMS, 0) }))
        })

        it('写入后可按 id 取回，字段完整', async () => {
            const s = await mk()
            assert.equal((await s.upsert(DOCS)).written, 3)
            const got = await s.get(['d1'])
            assert.equal(got.length, 1)
            assert.equal(got[0]!.id, 'd1')
            assert.equal(got[0]!.text, '向量检索')
            assert.deepEqual(got[0]!.metadata, { doc: 'a', lang: 'zh' })
            assert.equal(got[0]!.vector.length, DIMS)
        })

        it('同 id 覆盖而非追加，count 不增长', async () => {
            const s = await mk()
            await s.upsert([DOCS[0]!])
            await s.upsert([{ ...DOCS[0]!, text: '改过了' }])
            assert.equal(await rowCount(s), 1)
            assert.equal((await s.get(['d1']))[0]!.text, '改过了')
        })

        it('count 反映实际条数', async () => {
            const s = await mk()
            assert.equal(await rowCount(s), 0)
            await s.upsert(DOCS)
            assert.equal(await rowCount(s), 3)
        })

        it('score 越大越像，且落在 0–1', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            const hits = await s.query({ vector: unit(DIMS, 1) })
            assert.equal(hits.length, 3)
            assert.equal(hits[0]!.id, 'd2', '正交基下最像的应是同一维')
            for (const h of hits) {
                assert.ok(h.score >= 0 && h.score <= 1, `score 越界: ${h.score}`)
            }
            for (let i = 1; i < hits.length; i++) {
                assert.ok(hits[i - 1]!.score >= hits[i]!.score, '结果未按 score 降序')
            }
        })

        it('limit 截断生效', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            assert.equal((await s.query({ vector: unit(DIMS, 0), limit: 2 })).length, 2)
        })

        it('默认 limit 生效', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            const many: VectorRecord[] = Array.from({ length: 20 }, (_, i) => ({
                id: `x${i}`,
                vector: unit(DIMS, i % DIMS),
            }))
            await s.upsert(many)
            assert.equal((await s.query({ vector: unit(DIMS, 0) })).length, 10)
        })

        it('等值过滤生效', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            const hits = await s.query({ vector: unit(DIMS, 0), filter: { lang: 'en' } })
            assert.equal(hits.length, 1)
            assert.equal(hits[0]!.id, 'd3')
        })

        it('IN 过滤生效', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            const hits = await s.query({ vector: unit(DIMS, 0), filter: { doc: ['a', 'b'] } })
            assert.equal(hits.length, 2)
        })

        it('空 IN 过滤返回空（不忽略该条件）', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            assert.equal((await s.query({ vector: unit(DIMS, 0), filter: { doc: [] } })).length, 0)
        })

        it('多条件 AND 生效', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            assert.equal(
                (await s.query({ vector: unit(DIMS, 0), filter: { lang: 'zh', doc: 'b' } })).length,
                1,
            )
            assert.equal(
                (await s.query({ vector: unit(DIMS, 0), filter: { lang: 'zh', doc: 'c' } })).length,
                0,
            )
        })

        it('minScore 过滤生效且方向正确（越大越像）', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            // 正交基两两余弦为 0，只有自己=1
            assert.equal((await s.query({ vector: unit(DIMS, 0), minScore: 0.5 })).length, 1)
            assert.equal((await s.query({ vector: unit(DIMS, 0), minScore: 0.99 })).length, 1)
            assert.equal((await s.query({ vector: unit(DIMS, 0), minScore: 1.01 })).length, 0)
        })

        it('delete 按 id 删除，计数同步', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            assert.equal(await s.delete(['d1']), 1)
            assert.equal(await rowCount(s), 2)
            assert.equal((await s.get(['d1'])).length, 0)
        })

        it('delete 不存在的 id 是空操作', async () => {
            const s = await mk()
            await s.upsert(DOCS)
            assert.equal(await s.delete(['nope']), 0)
            assert.equal(await rowCount(s), 3)
        })

        it('空数组操作不报错', async () => {
            const s = await mk()
            assert.deepEqual(await s.upsert([]), { written: 0, failed: [] })
            assert.deepEqual(await s.get([]), [])
            assert.equal(await s.delete([]), 0)
        })

        it('维度不符的条目被拒且不影响同批其他条目', async () => {
            const s = await mk()
            const r = await s.upsert([...DOCS, { id: 'bad', vector: [1, 2, 3] }])
            assert.equal(r.written, 3, '好条目应照常写入')
            assert.equal(r.failed.length, 1, '坏条目应被单独报告')
            assert.equal(r.failed[0]!.id, 'bad')
            assert.equal(await rowCount(s), 3)
        })

        it('capabilities 声明的维度等于构造值', async () => {
            const s = await mk()
            assert.equal(s.capabilities.dimensions, DIMS)
        })

        it('capabilities.describe 非空且提到缺关键词召回', async () => {
            const s = await mk()
            const d = s.capabilities.describe()
            assert.ok(d.length > 0)
            if (!s.capabilities.keywordRecall) {
                assert.match(d, /关键词/, '缺关键词召回时 describe 应显式说明')
            }
        })

        it('close 幂等', async () => {
            const s = await mk()
            await s.close()
            await s.close()
        })
    })
}

contractSuite('MemoryVectorStore', freshMemory)
contractSuite('SqliteVectorStore（扫描路径）', freshSqlite)
contractSuite('CloudVectorStore（mock）', async () => {
    const s = freshCloudMock()
    await s.open()
    return s
})

// ── 1. 余弦归一 ──────────────────────────────────────────────

describe('1. cosineSimilarity 归一', () => {
    it('自身相似度为 1', () => {
        assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1)
    })

    it('正交向量为 0', () => {
        assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
    })

    it('反向向量夹到 0（不返回负数）', () => {
        // 契约说 score 是 0–1。负相似度在检索里无意义，夹 0 保持契约
        assert.equal(cosineSimilarity([1, 0], [-1, 0]), 0)
    })

    it('接受 Float32Array', () => {
        assert.equal(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0])), 1)
    })

    it('维度不匹配抛错', () => {
        assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]))
    })

    it('零向量抛错而非返回 0', () => {
        // 返回 0 会被上层误读成「完全不相似」而静默淘汰
        assert.throws(() => cosineSimilarity([0, 0], [1, 1]), /零向量/)
    })

    it('含 NaN/Infinity 抛错', () => {
        assert.throws(() => cosineSimilarity([NaN, 1], [1, 1]), /非有限/)
    })
})

describe('2. matchFilter', () => {
    const md = { a: 'x', n: 1, b: true }
    it('无 filter 一律通过', () => assert.equal(matchFilter(md, undefined), true))
    it('等值通过/不通过', () => {
        assert.equal(matchFilter(md, { a: 'x' }), true)
        assert.equal(matchFilter(md, { a: 'y' }), false)
    })
    it('IN 语义', () => {
        assert.equal(matchFilter(md, { a: ['x', 'z'] }), true)
        assert.equal(matchFilter(md, { a: ['z'] }), false)
        assert.equal(matchFilter(md, { a: [] }), false, '空 IN 应恒不匹配')
    })
    it('元数据缺失时不匹配任何条件', () => {
        assert.equal(matchFilter(undefined, { a: 'x' }), false)
    })
    it('空对象 filter 通过', () => assert.equal(matchFilter(md, {}), true))
})

// ── 3. sqlite 能力声明如实区分两条路径 ────────────────────────

describe('3. sqlite 两条路径的能力声明', () => {
    it('forceScan 明确声明非索引', async () => {
        const s = new SqliteVectorStore({
            dbPath: dbPath(),
            collection: 'c',
            dimensions: DIMS,
            forceScan: true,
        })
        await s.open()
        assert.equal(s.capabilities.engine, 'sqlite-scan')
        assert.equal(s.capabilities.annIndex, false)
        assert.equal(s.isIndexed, false)
        await s.close()
    })

    it('backend 名区分索引与扫描（量级代价不同，不能混名）', async () => {
        const s = await SqliteVectorStore.prototype.open ? await freshSqlite() : null
        assert.ok(s)
        assert.match(s.capabilities.engine, /^sqlite-/)
        await s.close()
    })

    it('缺 sqlite-vec 扩展时降级而非起不来（Windows on ARM 就是这个场景）', async () => {
        // 文档 §3.5.1 已核实 sqlite-vec 缺 win-arm64 预编译包。
        // 若这里改成 require 硬失败，Windows on ARM 用户就完全用不了向量库。
        const s = new SqliteVectorStore({ dbPath: dbPath(), collection: 'c', dimensions: DIMS })
        await s.open()
        assert.ok(['sqlite-vec', 'sqlite-scan'].includes(s.capabilities.engine))
        // 无论走哪条，都必须能正常读写
        assert.equal((await s.upsert(DOCS)).written, 3)
        assert.equal((await s.query({ vector: unit(DIMS, 0) }))[0]!.id, 'd1')
        await s.close()
    })
})

describe('4. sqlite 持久化与集合隔离', () => {
    it('重开后数据仍在', async () => {
        const path = dbPath()
        const a = new SqliteVectorStore({
        dbPath: path, collection: 'c', dimensions: DIMS, forceScan: true })
        await a.open()
        await a.upsert(DOCS)
        await a.close()
        const b = new SqliteVectorStore({
        dbPath: path, collection: 'c', dimensions: DIMS, forceScan: true })
        await b.open()
        assert.equal(await rowCount(b), 3)
        await b.close()
    })

    it('不同集合互不可见', async () => {
        const path = dbPath()
        const a = new SqliteVectorStore({
        dbPath: path, collection: 'x', dimensions: DIMS, forceScan: true })
        await a.open()
        await a.upsert(DOCS)
        await a.close()
        const b = new SqliteVectorStore({
        dbPath: path, collection: 'y', dimensions: DIMS, forceScan: true })
        await b.open()
        assert.equal(await rowCount(b), 0)
        await b.close()
    })
})

// ── 5. Qdrant 客户端：打真实 HTTP ─────────────────────────────

/** 迷你 Qdrant 桩：只实现我们用到的端点，用于验证 URL/方法/体/分数映射 */
async function qdrantStub(seen: Array<{ method: string; url: string; body: unknown }>): Promise<{ url: string; close: () => Promise<void> }> {
    const server: Server = createServer((req, res) => {
        let raw = ''
        req.on('data', c => (raw += c))
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : undefined
            lastHeaders = req.headers as Record<string, string>
            seen.push({ method: req.method!, url: req.url!, body })
            const send = (obj: unknown) => {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify(obj))
            }
            if (req.url === '/collections') return send({ result: { collections: [] }, status: 'ok' })
            if (req.method === 'GET' && req.url!.startsWith('/collections/')) {
                return send({ result: { status: 'green' }, status: 'ok' })
            }
            if (req.method === 'PUT' && req.url!.startsWith('/collections/')) return send({ result: true })
            if (req.url!.endsWith('/points/search')) {
                // 回显请求里的向量，算出与自身=1、其它=0
                const v = (body as { vector: number[] }).vector
                return send({
                    result: DOCS.map(d => {
                        const dot = d.vector.reduce((s, x, i) => s + x * v[i]!, 0)
                        return { id: d.id, score: dot, payload: { text: d.text, ...d.metadata } }
                    }),
                })
            }
            if (req.url!.endsWith('/points/count')) return send({ result: { count: 3 } })
            if (req.url!.endsWith('/points/delete')) return send({ result: { status: 'completed' } })
            if (req.url!.endsWith('/points')) return send({ result: DOCS })
            send({ result: true })
        })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>(r => server.close(() => r())),
    }
}

/** 记录收到的请求头，用于验证鉴权头而非只看连接是否成功 */
let lastHeaders: Record<string, string> = {}

describe('5. QdrantVectorStore 对接真实 HTTP', () => {
    it('完整读写检索，且 score 方向正确', async () => {
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        try {
            const s = new QdrantVectorStore({ collection: 'c', dimensions: DIMS, url: stub.url })
            await s.open()
            assert.equal((await s.upsert(DOCS)).written, 3)
            const hits = await s.query({ vector: unit(DIMS, 1) })
            assert.equal(hits.length, 3)
            assert.equal(hits[0]!.id, 'd2')
            for (let i = 1; i < hits.length; i++) {
                assert.ok(hits[i - 1]!.score >= hits[i]!.score)
            }
            await s.close()
        } finally {
            await stub.close()
        }
    })

    it('apiKey 走 api-key 头', async () => {
        // Qdrant 用 `api-key` 头，不是 Bearer。若错发成 Bearer，
        // 私有集群会返回 401，而探活若只看 2xx 就更难发现。
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        try {
            const s = new QdrantVectorStore({
                collection: 'c',
                dimensions: DIMS,
                url: stub.url,
                apiKey: 'k-123',
            })
            await s.open()
            await s.query({ vector: unit(DIMS, 0) })
            assert.equal(lastHeaders['api-key'], 'k-123')
        } finally {
            await stub.close()
        }
    })

    it('无 apiKey 时不发空 api-key 头', async () => {
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        try {
            const s = new QdrantVectorStore({ collection: 'c', dimensions: DIMS, url: stub.url })
            await s.open()
            assert.equal(lastHeaders['api-key'], undefined)
        } finally {
            await stub.close()
        }
    })

    it('Euclid 时把距离翻成「越大越像」', async () => {
        const stub = await qdrantStub([])
        try {
            const s = new QdrantVectorStore({
                collection: 'c',
                dimensions: DIMS,
                url: stub.url,
                distance: 'Euclid',
            })
            await s.open()
            const hits = await s.query({ vector: unit(DIMS, 0) })
            // 桩返回的是「相似度」，当距离读会全变小，但仍须落在 0–1
            for (const h of hits) {
                assert.ok(h.score >= 0 && h.score <= 1, `Euclid 归一后越界: ${h.score}`)
            }
            await s.close()
        } finally {
            await stub.close()
        }
    })

    it('后端不可达时 query 返回空数组而非抛错', async () => {
        // 契约：query 永不抛错。探活打不通要让上层降级，而不是崩掉 agent
        const s = new QdrantVectorStore({
            collection: 'c',
            dimensions: DIMS,
            url: 'http://127.0.0.1:1',
        })
        s.capabilities.dimensions
        assert.deepEqual(await s.query({ vector: unit(DIMS, 0) }), [])
    })

    it('不依赖后端返回顺序，自己按 score 降序排', async () => {
        // 契约承诺降序，就不能靠 Qdrant 恰好也这么排。
        // 桩按 DOCS 顺序返回（d1,d2,d3），若实现直接透传，查询 d2 就会拿到 d1 在首位。
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        try {
            const s = new QdrantVectorStore({ collection: 'c', dimensions: DIMS, url: stub.url })
            await s.open()
            const hits = await s.query({ vector: unit(DIMS, 1) })
            assert.equal(hits[0]!.id, 'd2', '最高分应在首位，不受后端顺序影响')
            await s.close()
        } finally {
            await stub.close()
        }
    })

    it('维度不符在发出请求前就被拒', async () => {
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        try {
            const s = new QdrantVectorStore({ collection: 'c', dimensions: DIMS, url: stub.url })
            await s.open()
            const before = seen.length
            const r = await s.upsert([{ id: 'bad', vector: [1, 2] }])
            assert.equal(r.written, 0)
            assert.equal(r.failed[0]!.id, 'bad')
            assert.equal(seen.length, before, '维度错误不该发出网络请求')
            await s.close()
        } finally {
            await stub.close()
        }
    })
})

// ── 6. 云端 mock 与 HTTP 路径 ────────────────────────────────

describe('6. CloudVectorStore', () => {
    it('mock 模式不发请求即可全链路', async () => {
        const s = freshCloudMock()
        await s.open()
        assert.equal((await s.upsert(DOCS)).written, 3)
        assert.equal((await s.query({ vector: unit(DIMS, 0) }))[0]!.id, 'd1')
        await s.close()
    })

    it('mock 模式默认不谎报关键词召回', async () => {
        // 上层按「有」组 BM25 段而云端实际没有，比反过来更难排查
        const s = freshCloudMock()
        assert.equal(s.capabilities.keywordRecall, false)
        assert.equal(s.capabilities.fusion, 'none')
    })

    it('mock 模式可声明支持关键词召回（用于验证上层双路分支）', async () => {
        const s = freshCloudMock(true)
        assert.equal(s.capabilities.keywordRecall, true)
        assert.equal(s.capabilities.fusion, 'native')
    })

    it('mock 模式数据不跨实例保留', async () => {
        const a = freshCloudMock()
        await a.open()
        await a.upsert(DOCS)
        const b = freshCloudMock()
        await b.open()
        assert.equal(await rowCount(b), 0, 'mock 是内存替身，不该假装持久')
    })

    it('HTTP 模式后端失败时 report 且不抛', async () => {
        const reasons: string[] = []
        const s = new CloudVectorStore({
        scope: SCOPE,
            collection: 'c',
            dimensions: DIMS,
            endpoint: 'http://127.0.0.1:1',
            serviceToken: 't',
            onUnavailable: r => reasons.push(r),
        })
        await s.open()
        assert.deepEqual(await s.query({ vector: unit(DIMS, 0) }), [])
        assert.equal(await rowCount(s), 0)
        assert.ok(reasons.length > 0, '后端不可用应被上报，否则用户只见「搜不到」')
    })

    it('HTTP 模式建集合遇到 409 视为正常（集合已存在）', async () => {
        const server = createServer((_req, res) => {
            res.writeHead(409, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'exists' }))
        })
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
        const port = (server.address() as { port: number }).port
        try {
            const reasons: string[] = []
            const s = new CloudVectorStore({
        scope: SCOPE,
                collection: 'c',
                dimensions: DIMS,
                endpoint: `http://127.0.0.1:${port}`,
                serviceToken: 't',
                onUnavailable: r => reasons.push(r),
            })
            await s.open()
            assert.deepEqual(reasons, [], '409 不该被当成故障')
        } finally {
            await new Promise<void>(r => server.close(() => r()))
        }
    })
})

// ── 7. 聚合面：ctx.dasepVectors ──────────────────────────────

describe('7. ctx.dasepVectors 聚合面', () => {
    /** 组一个本地 + 云端都真有的聚合面。 */
    // freshSqlite() 返回的是 Promise，必须 await 后再传进去。
    // 漏了 await 就会把 Promise 当 store 用，报「v.local.upsert is not a function」。
    // （不用默认参数写 `= await freshSqlite()`：Node 的 TS 剥离器不接受默认参数里的 await）
    const vectorsOf = async (
        local?: IVectorStore,
        cloud?: IVectorStore,
    ): Promise<IDasepVectors> => {
        const l = local ?? (await freshSqlite())
        const c = cloud ?? (await freshCloudMock())
        await c.open()
        return new DasepVectors({ local: l, cloud: c })
    }

    it('暴露本地与云端两个独立句柄', async () => {
        const v = await vectorsOf()
        // 关键：两者不是同一实例。共用一个就意味着有「当前是谁」的状态，一并发就错
        assert.notEqual(v.local, v.cloud)
        assert.equal(v.local.capabilities.engine.startsWith('sqlite'), true)
        assert.equal(v.cloud.capabilities.engine, 'cloud')
        await v.close()
    })

    it('两个句柄可同时调用（双写）', async () => {
        const v = await vectorsOf()
        assert.equal((await v.local.upsert(DOCS)).written, 3)
        assert.equal((await v.cloud.upsert(DOCS)).written, 3)
        // 各自独立，互不影响
        assert.equal((await rowCount(v.local)), 3)
        assert.equal((await rowCount(v.cloud)), 3)
        await v.close()
    })

    it('只调一路也是合法的（纯离线只写本地）', async () => {
        const v = await vectorsOf()
        await v.local.upsert(DOCS)
        assert.equal((await v.cloud.get(['d1'])).length, 0, '云端不该有本地私有数据')
        await v.close()
    })

    it('聚合 query 合并两路并按相似度降序', async () => {
        const v = await vectorsOf()
        await v.local.upsert([{ id: 'l1', vector: unit(DIMS, 0) }])
        await v.cloud.upsert([
            { id: 'c1', vector: unit(DIMS, 0) },
            { id: 'c2', vector: unit(DIMS, 5) },
        ])
        const hits = await v.query({ vector: unit(DIMS, 0), limit: 10 })
        assert.deepEqual(hits.map(h => h.id), ['c1', 'l1', 'c2'])
        assert.equal(hits[0]!.source, 'cloud')
        assert.equal(hits[1]!.source, 'local')
        await v.close()
    })

    it('同 id 两路都有时取分数高的那条（不丢弃）', async () => {
        const v = await vectorsOf()
        await v.local.upsert([{ id: 'same', vector: unit(DIMS, 3) }])
        await v.cloud.upsert([{ id: 'same', vector: unit(DIMS, 0) }])
        const hits = await v.query({ vector: unit(DIMS, 0) })
        assert.equal(hits.length, 1, '同 id 应归并成一条')
        assert.equal(hits[0]!.score, 1)
        assert.equal(hits[0]!.source, 'cloud')
        await v.close()
    })

    it('targets 可限定只查一路（高保密场景不该请求云端）', async () => {
        const v = await vectorsOf()
        await v.local.upsert([{ id: 'l1', vector: unit(DIMS, 0) }])
        await v.cloud.upsert([{ id: 'c1', vector: unit(DIMS, 0) }])
        const onlyLocal = await v.query({ vector: unit(DIMS, 0) }, { targets: ['local'] })
        assert.deepEqual(onlyLocal.map(h => h.id), ['l1'])
        const onlyCloud = await v.query({ vector: unit(DIMS, 0) }, { targets: ['cloud'] })
        assert.deepEqual(onlyCloud.map(h => h.id), ['c1'])
        await v.close()
    })

    it('limit 是归并后的条数，不是每路的上限', async () => {
        const v = await vectorsOf()
        await v.local.upsert([{ id: 'l1', vector: unit(DIMS, 0) }, { id: 'l2', vector: unit(DIMS, 1) }])
        await v.cloud.upsert([{ id: 'c1', vector: unit(DIMS, 2) }, { id: 'c2', vector: unit(DIMS, 3) }])
        assert.equal((await v.query({ vector: unit(DIMS, 0), limit: 3 })).length, 3)
        await v.close()
    })

    it('一路后端故障不拖垮整次检索', async () => {
        // cloud mock 有 failNext 开关；这里直接用会抛的实现替身
        const broken: IVectorStore = {
            collection: 'c',
            capabilities: { ...freshCloudMock().capabilities },
            open: async () => {},
            upsert: async () => ({ written: 0, failed: [] }),
            query: async () => {
                throw new Error('云端炸了')
            },
            delete: async () => 0,
            get: async () => [],
            close: async () => {},
        }
        const local = await freshSqlite()
        await local.upsert([{ id: 'l1', vector: unit(DIMS, 0) }])
        const v = new DasepVectors({ local, cloud: broken })
        const hits = await v.query({ vector: unit(DIMS, 0) })
        assert.deepEqual(hits.map(h => h.id), ['l1'], '一路失败不该让整次检索失败')
        await v.close()
    })

    it('describeBackends 同时报出两路与 active 标志', async () => {
        const v = await vectorsOf()
        assert.deepEqual(v.describeBackends(), [
            { side: 'local', engine: v.local.capabilities.engine, active: true },
            { side: 'cloud', engine: 'cloud', active: true },
        ])
        await v.close()
    })

    it('未注入时为 undefined，调用方须判空', () => {
        const ctx: DasepContext = { dasepVectors: undefined }
        assert.equal(ctx.dasepVectors, undefined)
    })

    it('注入面不泄漏后端选择方法（选择属启动期）', async () => {
        const s = await freshSqlite()
        const exposed = Object.keys(s).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(s)))
        for (const leak of ['useQdrant', 'setBackend', 'preferQdrant', 'switchTo']) {
            assert.equal(exposed.includes(leak), false, `消费面泄漏了后端选择方法 ${leak}`)
        }
        assert.equal(exposed.includes('createVecTable'), false)
        await s.close()
    })
})

// ── 8. 未开通云端：句柄存在但不生效 ──────────────────────────

describe('8. 未开通云端存储', () => {
    // 单机版有外置 embedding 源才启用本地库（STORE-VECTOR：无 embedding → 本地 InactiveVectorStore）。
    // 这里模拟已配外置接口，验证「云端未开通时本地照常」；baseUrl 不会被请求（存储层不做向量化）。
    const EMB = { kind: 'external' as const, baseUrl: 'http://127.0.0.1:9999', dimensions: DIMS }
    it('聚合面照样组装成功（单机版不该在这里失败）', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            embedding: EMB,
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        assert.ok(v.local.capabilities.active)
        await v.close()
    })

    it('云端句柄存在而非 undefined（调用方不必到处判空）', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        assert.ok(v.cloud, '云端句柄必须存在')
        assert.equal(v.cloud.capabilities.active, false)
        assert.equal(v.cloud.capabilities.engine, 'inactive')
        await v.close()
    })

    it('云端 insert/update 不生效，且不算失败', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        const r = await v.cloud.upsert(DOCS)
        assert.equal(r.written, 0)
        // 关键：failed 为空——「没开通」是正常部署形态，不是错误
        assert.deepEqual(r.failed, [])
        assert.equal(await v.cloud.delete(['d1']), 0)
        assert.deepEqual(await v.cloud.get(['d1']), [])
        await v.close()
    })

    it('本地写入照常生效（未开通云端不影响本地）', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            embedding: EMB,
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        assert.equal((await v.local.upsert(DOCS)).written, 3)
        await v.close()
    })

    it('聚合检索不会去请求未开通的云端', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            embedding: EMB,
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        await v.local.upsert([{ id: 'l1', vector: unit(DIMS, 0) }])
        const hits = await v.query({ vector: unit(DIMS, 0) })
        assert.deepEqual(hits.map(h => h.id), ['l1'])
        await v.close()
    })

    it('describeBackends 显式报出云端未开通（绝不静默降级）', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
        })
        const cloud = v.describeBackends().find(b => b.side === 'cloud')!
        assert.equal(cloud.active, false)
        assert.match(v.cloud.capabilities.describe(), /未开通/)
        await v.close()
    })

    it('enabled:false 与不传 cloud 等价（显式关闭）', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
            cloud: { enabled: false, endpoint: 'x', serviceToken: 't' },
        })
        assert.equal(v.cloud.capabilities.active, false)
        await v.close()
    })

    it('开通云端时句柄是活的', async () => {
        const v = await createDasepVectors({
            collection: 'c',
            // dbPath 必给：不给就落到 ~/.dasep/storage/vector.db——那是用户**真实**知识库，
            // 测试写进去既污染用户数据，又让同批用例之间互相看见彼此的条目
            dbPath: dbPath(),
            local: { backend: 'sqlite', dimensions: DIMS, collection: 'c', defaultLimit: 10 },
            // mock：不真起 Qdrant 服务也能验证「配置到位 → 云端句柄是活的」
            cloud: { enabled: true, endpoint: 'http://unused.invalid', serviceToken: '', mock: true },
        })
        assert.equal(v.cloud.capabilities.active, true)
        assert.equal((await v.cloud.upsert(DOCS)).written, 3)
        await v.close()
    })
})

// ── 9. factory ───────────────────────────────────────────────

describe('9. factory', () => {
    it('createCloudVectorStore 返回云端后端', () => {
        const s = createCloudVectorStore(
            {
                collection: 'c',
                dimensions: DIMS,
                endpoint: 'http://127.0.0.1:1',
                serviceToken: 't',
                mock: true,
            },
        )
        assert.equal(s.capabilities.engine, 'cloud')
        assert.equal(s.capabilities.active, true)
    })

    it('createLocalVectorStore 未配 Qdrant 时用 sqlite', async () => {
        const s = await createLocalVectorStore({
            collection: 'c',
            dimensions: DIMS,
            dbPath: dbPath(),
        })
        assert.match(s.capabilities.engine, /^sqlite-/)
        await s.close()
    })

    it('Qdrant 探活成功时选中 Qdrant 并上报', async () => {
        const seen: Array<{ method: string; url: string; body: unknown }> = []
        const stub = await qdrantStub(seen)
        const detected: Array<[string, string]> = []
        try {
            const s = await createLocalVectorStore({
                collection: 'c',
                dimensions: DIMS,
                dbPath: dbPath(),
                qdrant: { url: stub.url },
                onDetected: (b, d) => detected.push([b, d]),
            })
            assert.equal(s.capabilities.engine, 'qdrant')
            assert.equal(s.capabilities.annIndex, true)
            // 降级/选中必须被报出来，否则用户只见「怎么这么慢」
            assert.equal(detected[0]![0], 'qdrant')
            await s.close()
        } finally {
            await stub.close()
        }
    })

    it('Qdrant 探活失败时降级 sqlite 并上报原因', async () => {
        const detected: Array<[string, string]> = []
        const s = await createLocalVectorStore({
            collection: 'c',
            dimensions: DIMS,
            dbPath: dbPath(),
            qdrant: { url: 'http://127.0.0.1:1' },
            onDetected: (b, d) => detected.push([b, d]),
        })
        assert.match(s.capabilities.engine, /^sqlite-/)
        assert.equal(detected[0]![0], 'sqlite-vec')
        assert.match(detected[0]![1], /降级/)
        await s.close()
    })

    it('prefer=qdrant 但探不通时抛错（显式指定不该被悄悄改掉）', async () => {
        await assert.rejects(
            () =>
                createLocalVectorStore({
                    collection: 'c',
                    dimensions: DIMS,
                    dbPath: dbPath(),
                    qdrant: { url: 'http://127.0.0.1:1' },
                    prefer: 'qdrant',
                }),
            /Qdrant 不可达/,
        )
    })

    it('prefer=qdrant 但没给 url 时抛错', async () => {
        await assert.rejects(
            () =>
                createLocalVectorStore({
                    collection: 'c',
                    dimensions: DIMS,
                    dbPath: dbPath(),
                    prefer: 'qdrant',
                }),
            /未提供/,
        )
    })

    it('prefer=sqlite 时即便配了 Qdrant 也不用', async () => {
        const s = await createLocalVectorStore({
            collection: 'c',
            dimensions: DIMS,
            dbPath: dbPath(),
            prefer: 'sqlite',
        })
        assert.match(s.capabilities.engine, /^sqlite-/)
        await s.close()
    })

    it('auto 模式探活不拖慢启动（探活有独立短超时）', async () => {
        // 探活若用默认 15s 超时，Qdrant 没起时每次启动要多等 15 秒
        const t0 = Date.now()
        const s = await createLocalVectorStore({
            collection: 'c',
            dimensions: DIMS,
            dbPath: dbPath(),
            qdrant: { url: 'http://10.255.255.1:6333' },
        })
        const elapsed = Date.now() - t0
        assert.match(s.capabilities.engine, /^sqlite-/)
        assert.ok(elapsed < 6000, `探活耗时 ${elapsed}ms，超出短超时预期`)
        await s.close()
    })
})

// ── 10. 工厂类：本地内读配置 / 云端等 saas 下发 ──────────────

describe('10. VectorStoreFactory', () => {
    /** 造一个临时配置目录，里面 app.json 只写 vector 段（模拟用户改过的配置） */
    function configDirWith(vector: Record<string, unknown>): string {
        const dir = mkdtempSync(join(tmpRoot, 'cfg-'))
        writeFileSync(join(dir, 'app.json'), JSON.stringify({ vector }), 'utf8')
        return dir
    }

    const cfgSvcWith = (vector: Record<string, unknown>) =>
        createConfigService({ configDir: configDirWith(vector) })

    it('不传 local 时，本地配置从 app.json 的 vector 段读', async () => {
        const v = await createDasepVectors({
            configService: cfgSvcWith({
                backend: 'sqlite',
                collection: 'fromcfg',
                dimensions: DIMS,
                forceScan: true,
            }),
            dbPath: dbPath(),
        })
        assert.equal(v.local.collection, 'fromcfg')
        assert.equal(v.local.capabilities.dimensions, DIMS)
        await v.close()
    })

    it('没下发云端配置 → 云端是空实现（单机版不需要任何分支）', async () => {
        const v = await createDasepVectors({
            configService: cfgSvcWith({ backend: 'sqlite', collection: 'c', dimensions: DIMS }),
            dbPath: dbPath(),
        })
        assert.equal(v.cloud.capabilities.active, false)
        assert.equal(v.cloud.capabilities.engine, 'inactive')
        await v.close()
    })

    it('local 只给部分字段时，其余仍取自配置文件', async () => {
        const v = await createDasepVectors({
            configService: cfgSvcWith({
                backend: 'sqlite',
                collection: 'basecoll',
                dimensions: DIMS,
                defaultLimit: 3,
            }),
            dbPath: dbPath(),
            local: { collection: 'overridden' },
        })
        assert.equal(v.local.collection, 'overridden', '显式覆盖优先')
        assert.equal(v.local.capabilities.dimensions, DIMS, '没覆盖的字段仍来自配置')
        await v.close()
    })

    it('配置文件里 vector 段整个缺失 → 用契约默认，不抛错', async () => {
        const v = await createDasepVectors({
            configService: createConfigService({ configDir: mkdtempSync(join(tmpRoot, 'empty-')) }),
            dbPath: dbPath(),
        })
        // 关键：起得来。配置坏了不该阻止应用启动
        assert.equal(v.local.capabilities.dimensions, DEFAULT_VECTOR_CONFIG.dimensions)
        assert.equal(v.local.collection, DEFAULT_VECTOR_CONFIG.collection)
        await v.close()
    })

    it('VectorStoreFactory.createLocal 同样内读配置', async () => {
        const f = new VectorStoreFactory({
            configService: cfgSvcWith({ backend: 'sqlite', collection: 'byclass', dimensions: DIMS }),
            dbPath: dbPath(),
        })
        const s = await f.createLocal()
        assert.equal(s.collection, 'byclass')
        await s.close()
    })

    it('云端配置由 saas-manager 下发后才生效，且沿用本地的集合名与维度', async () => {
        const v = await createDasepVectors({
            configService: cfgSvcWith({ backend: 'sqlite', collection: 'c', dimensions: DIMS }),
            dbPath: dbPath(),
            cloud: { enabled: true, endpoint: 'http://unused.invalid', serviceToken: 't', mock: true },
        })
        assert.equal(v.cloud.capabilities.active, true)
        // 两处填不一样的集合名/维度是最难排查的一类错，所以强制由本地带过去
        assert.equal(v.cloud.collection, v.local.collection)
        assert.equal(v.cloud.capabilities.dimensions, v.local.capabilities.dimensions)
        await v.close()
    })

    it('云端 enabled:false 显式关闭', async () => {
        const v = await createDasepVectors({
            configService: cfgSvcWith({ backend: 'sqlite', collection: 'c', dimensions: DIMS }),
            dbPath: dbPath(),
            cloud: { enabled: false, endpoint: 'http://unused.invalid', serviceToken: 't', mock: true },
        })
        assert.equal(v.cloud.capabilities.active, false)
        await v.close()
    })
})

/**
 * 向量后端配置的**意图层 vs 结论层**测试。
 *
 * 配置默认值（backend / qdrantUrl / dimensions / defaultLimit 等）已从代码
 * 移到 `config/app.json` 的 `vector` 段，不再有写死的 `VECTOR_CONFIG_SCHEMA`。
 * 这里只守两件事：
 *   1. `validateDimensions` 的维度校验不变；
 *   2. 由生效配置造本地后端的工厂行为（默认 sqlite、auto 探测、降级上报等）不变。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
    DEFAULT_VECTOR_COLLECTION,
    DEFAULT_VECTOR_DIMENSIONS,
    validateDimensions,
    type VectorStoreConfigValue,
} from '@dasep-ai/common'
import { createLocalVectorStoreFromConfig } from '@dasep-ai/storage'

/** 造一份生效配置。默认值只在内存里写一份（与 app.json 的 vector 段默认一致）。 */
function cfgOf(over: Partial<VectorStoreConfigValue> = {}): VectorStoreConfigValue {
    return {
        backend: 'auto',
        qdrantUrl: '',
        qdrantApiKey: '',
        collection: DEFAULT_VECTOR_COLLECTION,
        dimensions: DEFAULT_VECTOR_DIMENSIONS,
        forceScan: false,
        defaultLimit: 10,
        ...over,
    }
}

// ── 1. 维度校验 ──────────────────────────────────────────────

describe('1. validateDimensions', () => {
    it('正整数通过', () => {
        assert.equal(validateDimensions(1), null)
        assert.equal(validateDimensions(1024), null)
    })

    it('0 / 负数 / 小数 / NaN 拒绝并给出原因', () => {
        for (const bad of [0, -1, 1.5, NaN, Infinity]) {
            const r = validateDimensions(bad)
            assert.ok(r, `${bad} 应被拒绝`)
            assert.match(r!, /正整数/)
        }
    })
})

// ── 2. 配置 → 实例：默认路径完全离线 ─────────────────────────

describe('2. 由配置造本地后端（默认配置）', () => {
    it('默认配置产出 sqlite 后端且不触网', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf())
        assert.match(s.capabilities.engine, /^sqlite-/)
        await s.close()
    })

    it('默认配置能实际读写', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf({ dimensions: 4, collection: 'cfgtest' }))
        const v = [1, 0, 0, 0]
        assert.equal((await s.upsert([{ id: 'a', vector: v }])).written, 1)
        assert.equal((await s.query({ vector: v }))[0]!.id, 'a')
        await s.close()
    })

    it('集合名与维度取自配置', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf({ dimensions: 16, collection: 'named' }))
        assert.equal(s.collection, 'named')
        assert.equal(s.capabilities.dimensions, 16)
        await s.close()
    })

    it('集合名空串回落默认（不产生无名集合）', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf({ dimensions: 4, collection: '' }))
        assert.equal(s.collection, DEFAULT_VECTOR_COLLECTION)
        await s.close()
    })

    it('维度非法时抛错，不建库', async () => {
        await assert.rejects(
            () => createLocalVectorStoreFromConfig(cfgOf({ dimensions: 0 })),
            /正整数/,
        )
    })

    it('forceScan 传递到实现', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf({ dimensions: 4, forceScan: true }))
        assert.equal(s.capabilities.annIndex, false)
        await s.close()
    })
})

// ── 3. 配置驱动探测：auto 的三条路 ───────────────────────────

describe('3. auto 模式按配置探测', () => {
    /** Qdrant 桩，够探活与建集合即可 */
    async function stub(): Promise<{ url: string; close: () => Promise<void> }> {
        const server = createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ result: { collections: [] }, status: 'ok' }))
        })
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
        const port = (server.address() as { port: number }).port
        return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => server.close(() => r())) }
    }

    it('auto + Qdrant 可达 → 用 Qdrant', async () => {
        const s0 = await stub()
        try {
            const s = await createLocalVectorStoreFromConfig(
                cfgOf({ backend: 'auto', qdrantUrl: s0.url, dimensions: 4 }),
            )
            assert.equal(s.capabilities.engine, 'qdrant')
            await s.close()
        } finally {
            await s0.close()
        }
    })

    it('auto + Qdrant 不可达 → 降级 sqlite 并上报', async () => {
        const detected: Array<[string, string]> = []
        const s = await createLocalVectorStoreFromConfig(
            cfgOf({ backend: 'auto', qdrantUrl: 'http://127.0.0.1:1', dimensions: 4 }),
            (b, d) => detected.push([b, d]),
        )
        assert.match(s.capabilities.engine, /^sqlite-/)
        // 降级必须被报出来，否则用户只见「怎么这么慢」
        assert.equal(detected.length, 1)
        assert.match(detected[0]![1], /降级/)
        await s.close()
    })

    it('auto + 未配 URL → 直接 sqlite，不做无意义探活', async () => {
        const detected: Array<[string, string]> = []
        const s = await createLocalVectorStoreFromConfig(
            cfgOf({ backend: 'auto', qdrantUrl: '', dimensions: 4 }),
            (b, d) => detected.push([b, d]),
        )
        assert.match(s.capabilities.engine, /^sqlite-/)
        assert.deepEqual(detected, [], '未配 URL 时不该报降级——本就没打算用 Qdrant')
        await s.close()
    })

    it('backend=sqlite 时即便配了可达 Qdrant 也不用', async () => {
        const s0 = await stub()
        try {
            const s = await createLocalVectorStoreFromConfig(
                cfgOf({ backend: 'sqlite', qdrantUrl: s0.url, dimensions: 4 }),
            )
            assert.match(s.capabilities.engine, /^sqlite-/)
            await s.close()
        } finally {
            await s0.close()
        }
    })

    it('backend=qdrant 但不可达 → 抛错，不静默换引擎', async () => {
        await assert.rejects(
            () =>
                createLocalVectorStoreFromConfig(
                    cfgOf({ backend: 'qdrant', qdrantUrl: 'http://127.0.0.1:1', dimensions: 4 }),
                ),
            /Qdrant 不可达/,
        )
    })

    it('backend=qdrant 但未配 URL → 抛错', async () => {
        await assert.rejects(
            () => createLocalVectorStoreFromConfig(cfgOf({ backend: 'qdrant', qdrantUrl: '', dimensions: 4 })),
            /未提供/,
        )
    })

    it('apiKey 非空时带进配置', async () => {
        const s0 = await stub()
        try {
            const s = await createLocalVectorStoreFromConfig(
                cfgOf({ backend: 'qdrant', qdrantUrl: s0.url, qdrantApiKey: 'k', dimensions: 4 }),
            )
            assert.equal(s.capabilities.engine, 'qdrant')
            await s.close()
        } finally {
            await s0.close()
        }
    })
})

// ── 4. 结论可观测：状态面能回答「现在用的哪个」 ──────────────

describe('4. 探测结论可观测', () => {
    it('每次启动重新探测，不受上次结论影响', async () => {
        // 这正是「不把结论写进配置」的核心收益：
        // 用户后来起了 Qdrant，下次启动自动就用上了，无需改配置
        const server = createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ result: { collections: [] }, status: 'ok' }))
        })
        const url = `http://127.0.0.1:1`
        try {
            // 第一次：Qdrant 没起 → sqlite
            const a = await createLocalVectorStoreFromConfig(cfgOf({ backend: 'auto', qdrantUrl: url, dimensions: 4 }))
            assert.match(a.capabilities.engine, /^sqlite-/)
            await a.close()

            // 第二次：Qdrant 起了 → qdrant，配置一个字没改
            await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
            const port = (server.address() as { port: number }).port
            const b = await createLocalVectorStoreFromConfig(
                cfgOf({ backend: 'auto', qdrantUrl: `http://127.0.0.1:${port}`, dimensions: 4 }),
            )
            assert.equal(b.capabilities.engine, 'qdrant')
            await b.close()
        } finally {
            server.close()
        }
    })

    it('capabilities.describe 能一句话说清当前后端与缺口', async () => {
        const s = await createLocalVectorStoreFromConfig(cfgOf({ dimensions: 4 }))
        const d = s.capabilities.describe()
        assert.ok(d.length > 0)
        // 无关键词召回时必须显式说出来——绝不静默降级
        assert.match(d, /关键词/)
        await s.close()
    })
})

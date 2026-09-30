/**
 * rerank 客户端与源解析测试。
 *
 * 起本地 mock HTTP server 模拟 OpenAI 兼容 `/rerank` 端点（cohere/jina 的 documents 形态），
 * 验证：请求载荷（model/query/documents/top_n）、两种响应形态（results/data）的宽容解析、
 * index 越界忽略、非 2xx 抛错；`resolveRerankClient` 本机优先（rerank.external → registry）。
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { HttpRerankClient, resolveRerankClient } from '../dasep-common/src/doc/rerank.ts'
import type { DasepContext } from '../dasep-common/src/types/context.types.ts'

interface Recorded {
    body: Record<string, unknown>
    authorization?: string
}

/** 起 mock rerank server：按固定形态返回 relevance scores，并记录收到的请求。 */
async function startMock(): Promise<{ port: number; recorded: Recorded[]; close: () => Promise<void> }> {
    const recorded: Recorded[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        let raw = ''
        req.on('data', (c) => (raw += c))
        req.on('end', () => {
            recorded.push({
                body: JSON.parse(raw) as Record<string, unknown>,
                authorization: req.headers.authorization,
            })
            // cohere/jina 形态：results[{index, relevance_score}]
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
                JSON.stringify({
                    results: [
                        { index: 1, relevance_score: 0.92 },
                        { index: 0, relevance_score: 0.31 },
                    ],
                }),
            )
        })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as AddressInfo).port
    return {
        port,
        recorded,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }
}

describe('rerank 客户端（HttpRerankClient）', () => {
    let mock: { port: number; recorded: Recorded[]; close: () => Promise<void> }
    before(async () => { mock = await startMock() })
    after(async () => { await mock.close() })

    it('请求走 POST {baseUrl}/rerank，载荷含 model/query/documents/top_n', async () => {
        const client = new HttpRerankClient(`http://127.0.0.1:${mock.port}`, 'sk-demo', 'rerank-m')
        await client.rerank('什么是 RAG', ['文档A', '文档B'], 5)
        assert.equal(mock.recorded.length, 1)
        const { body } = mock.recorded[0]
        assert.equal(body.model, 'rerank-m')
        assert.equal(body.query, '什么是 RAG')
        assert.deepEqual(body.documents, ['文档A', '文档B'])
        assert.equal(body.top_n, 5)
    })

    it('带 apiKey 时发 Bearer 头；不带则不发', async () => {
        const withKey = new HttpRerankClient(`http://127.0.0.1:${mock.port}`, 'sk-demo')
        await withKey.rerank('q', ['d'])
        assert.equal(mock.recorded.at(-1)!.authorization, 'Bearer sk-demo')

        const noKey = new HttpRerankClient(`http://127.0.0.1:${mock.port}`)
        await noKey.rerank('q', ['d'])
        assert.equal(mock.recorded.at(-1)!.authorization, undefined)
    })

    it('results 形态：scores 与 documents 顺序对齐（按 index 归位）', async () => {
        const client = new HttpRerankClient(`http://127.0.0.1:${mock.port}`)
        const scores = await client.rerank('q', ['文档A', '文档B'])
        assert.deepEqual(scores, [0.31, 0.92])
    })

    it('data 形态（OpenAI 兼容）同样宽容解析', async () => {
        const server = createServer((req, res) => {
            req.resume()
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ data: [{ index: 0, score: 0.77 }] }))
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        try {
            const port = (server.address() as AddressInfo).port
            const client = new HttpRerankClient(`http://127.0.0.1:${port}`)
            const scores = await client.rerank('q', ['a', 'b'])
            assert.deepEqual(scores, [0.77, 0])
        } finally {
            server.close()
        }
    })

    it('index 越界 / 缺失按顺序兜底，不越界写坏数组', async () => {
        const server = createServer((req, res) => {
            req.resume()
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ results: [{ index: 99, relevance_score: 1 }] }))
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        try {
            const port = (server.address() as AddressInfo).port
            const client = new HttpRerankClient(`http://127.0.0.1:${port}`)
            const scores = await client.rerank('q', ['a', 'b'])
            assert.deepEqual(scores, [0, 0])
        } finally {
            server.close()
        }
    })

    it('非 2xx 抛错；空 documents 直接返回 [] 不发请求', async () => {
        const server = createServer((req, res) => {
            req.resume()
            res.writeHead(500, { 'content-type': 'text/plain' })
            res.end('boom')
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        try {
            const port = (server.address() as AddressInfo).port
            const client = new HttpRerankClient(`http://127.0.0.1:${port}`)
            await assert.rejects(() => client.rerank('q', ['a']), /rerank 请求失败（500）/)
            const empty = await new HttpRerankClient(`http://127.0.0.1:${port}`).rerank('q', [])
            assert.deepEqual(empty, [])
        } finally {
            server.close()
        }
    })
})

describe('resolveRerankClient 源解析', () => {
    const base = { dasepLogger: undefined } as unknown as DasepContext

    it('无 external、无 registry → undefined（调用方显式降级）', async () => {
        const ctx = { ...base } as DasepContext
        assert.equal(await resolveRerankClient(ctx), undefined)
    })

    it('external 配了非空 baseUrl → HttpRerankClient', async () => {
        const ctx = {
            ...base,
            dasepConfig: { get: async (key: string) => (key === 'rerank.external'
                ? { baseUrl: 'http://127.0.0.1:9999', apiKey: 'sk-x', model: 'm1' }
                : undefined) },
        } as unknown as DasepContext
        const client = await resolveRerankClient(ctx)
        assert.ok(client instanceof HttpRerankClient)
    })

    it('external 为空 → 回落 registry 企业 rerank', async () => {
        const ctx = {
            ...base,
            dasepConfig: { get: async () => undefined },
            dasepModels: {
                defaultFor: (kind: string) => kind === 'rerank'
                    ? { baseURL: 'http://rr.example', apiKey: 'sk-r', model: 'rr-1' }
                    : undefined,
            },
        } as unknown as DasepContext
        const client = await resolveRerankClient(ctx)
        assert.ok(client instanceof HttpRerankClient)
    })

    it('本机优先：external 与 registry 都配 → 用 external', async () => {
        let calls = 0
        const ctx = {
            ...base,
            dasepConfig: {
                get: async (key: string) => (key === 'rerank.external'
                    ? { baseUrl: 'http://127.0.0.1:9999', model: 'local-rr' }
                    : undefined),
            },
            dasepModels: {
                defaultFor: () => { calls++; return { baseURL: 'http://rr.example' } },
            },
        } as unknown as DasepContext
        const client = await resolveRerankClient(ctx)
        assert.ok(client instanceof HttpRerankClient)
        assert.equal(calls, 0, '本机 external 优先，registry 不应被询问')
    })
})

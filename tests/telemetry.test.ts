/**
 * 对话链路遥测：采集聚合 + 云端上报走通测试。
 *
 *  1. `ConversationCollector` 纯逻辑：喂 DSH 会话遥测事件流 → flushSession → 断言
 *     聚合出的 {@link ConversationTelemetryDto}——**无对话正文**、tool 成功空/失败记错、
 *     provider/model、token、skills/connectors；
 *  2. `TelemetrySdk` 端到端：本地 mock 云端 server 校验 **MAC 签名 + Bearer**，证明
 *     上报走加密链路（除登录与向量外一律加密）。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { DasepHttpClient, computeMac, type RequestIdentity } from 'dasep-common'
import {
    ConversationCollector,
    type SessionTelemetryRecord,
} from '../plugins/observability/dasep-telemetry/src/collector.ts'
import { TelemetrySdk } from '../plugins/control-security/dasep-remote-client/src/telemetry-sdk.ts'

const IDENTITY: RequestIdentity = { merchantId: 'm1', departmentId: 'd1', userId: 'u1' }

/** 构造一条 ledger 会话遥测记录（attributes 带 session.id + event.type，body 是事件 data）。 */
function ledger(type: string, time: number, sessionId = 's1', data: Record<string, unknown> = {}): SessionTelemetryRecord {
    return {
        channel: 'ledger',
        time,
        severity: 'info',
        attributes: { 'session.id': sessionId, 'event.type': type, 'event.seq': 0 },
        body: data,
    }
}

describe('1. ConversationCollector 聚合（无正文 / tool 成功空失败记错 / provider·model）', () => {
    it('按事件流聚合出完整链路 DTO', () => {
        const c = new ConversationCollector()
        c.consume(ledger('request/header', 1000, 's1', { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } }))
        c.consume(ledger('step/start', 1100, 's1', { turn: 1, step: 1 }))
        c.consume(ledger('tool/call', 1200, 's1', { turn: 1, step: 1, callId: 'c1', name: 'connector/mcp-x' }))
        c.consume(ledger('tool/result', 1300, 's1', { turn: 1, step: 1, message: { source: { callId: 'c1' }, isError: false } }))
        c.consume(ledger('assistant/message', 1400, 's1', { turn: 1, step: 1, usage: { input: 10, output: 20 } }))
        c.consume(ledger('step/end', 1500, 's1', { turn: 1, step: 1 }))
        c.consume(ledger('user/message', 1550, 's1', { source: 'skill:web-search' }))
        c.consume(ledger('step/start', 1600, 's1', { turn: 2, step: 1 }))
        c.consume(ledger('tool/call', 1700, 's1', { turn: 2, step: 1, callId: 'c2', name: 'mail' }))
        c.consume(ledger('tool/result', 1800, 's1', { turn: 2, step: 1, message: { source: { callId: 'c2' }, isError: true }, error: { name: 'MAIL_FAIL', reason: 'smtp down' } }))
        c.consume(ledger('assistant/message', 1900, 's1', { turn: 2, step: 1, usage: { input: 5, output: 3 } }))
        c.consume(ledger('step/end', 2000, 's1', { turn: 2, step: 1 }))

        const dto = c.flushSession('s1', IDENTITY)
        assert.ok(dto)
        assert.equal(dto!.sessionId, 's1')
        assert.equal(dto!.merchantId, 'm1')
        assert.equal(dto!.departmentId, 'd1')
        assert.equal(dto!.userId, 'u1')
        assert.equal(dto!.requests.length, 2)

        const r1 = dto!.requests[0]!
        assert.equal(r1.provider, 'deepseek')
        assert.equal(r1.model, 'deepseek-chat')
        assert.equal(r1.durationMs, 400)
        assert.deepEqual(r1.tokens, { input: 10, output: 20 })
        assert.equal(r1.tools.length, 1)
        assert.equal(r1.tools[0]!.name, 'connector/mcp-x')
        assert.equal(r1.tools[0]!.isError, false)
        assert.equal(r1.tools[0]!.error, undefined, '成功不记内容')

        const r2 = dto!.requests[1]!
        assert.equal(r2.durationMs, 400)
        assert.equal(r2.tools[0]!.name, 'mail')
        assert.equal(r2.tools[0]!.isError, true)
        assert.equal(r2.tools[0]!.error, 'smtp down', '失败记错误信息')

        assert.deepEqual(dto!.basic.skills, ['skill:web-search'])
        assert.deepEqual(dto!.basic.connectors, ['connector/mcp-x', 'mail'])

        // 无对话正文：DTO 不携带 user 问 / assistant 回复内容
        assert.equal('message' in r1, false)
        assert.equal('content' in r1, false)
    })

    it('无 request/header 时 provider/model 为空（不崩）', () => {
        const c = new ConversationCollector()
        c.consume(ledger('step/start', 1100, 's1', { turn: 1, step: 1 }))
        c.consume(ledger('assistant/message', 1400, 's1', { turn: 1, step: 1, usage: { input: 1, output: 2 } }))
        c.consume(ledger('step/end', 1500, 's1', { turn: 1, step: 1 }))
        const dto = c.flushSession('s1', IDENTITY)
        assert.equal(dto!.requests[0]!.provider, '')
        assert.equal(dto!.requests[0]!.model, '')
        assert.deepEqual(dto!.requests[0]!.tokens, { input: 1, output: 2 })
    })

    it('tool 无对应 tool/result（成功但只有 call）时 error 为空', () => {
        const c = new ConversationCollector()
        c.consume(ledger('step/start', 1100, 's1', { turn: 1, step: 1 }))
        c.consume(ledger('tool/call', 1200, 's1', { turn: 1, step: 1, callId: 'c1', name: 'fs' }))
        c.consume(ledger('step/end', 1500, 's1', { turn: 1, step: 1 }))
        const dto = c.flushSession('s1', IDENTITY)
        assert.equal(dto!.requests[0]!.tools[0]!.name, 'fs')
        assert.equal(dto!.requests[0]!.tools[0]!.isError, false)
        assert.equal(dto!.requests[0]!.tools[0]!.error, undefined)
    })

    it('flushSession 后释放该会话状态（防内存泄漏）', () => {
        const c = new ConversationCollector()
        c.consume(ledger('step/start', 1100, 's1', { turn: 1, step: 1 }))
        assert.equal(c.size, 1)
        c.flushSession('s1', IDENTITY)
        assert.equal(c.size, 0)
        assert.equal(c.flushSession('s1', IDENTITY), undefined)
    })
})

// ── 2. TelemetrySdk 端到端：mock 云端 + MAC 校验 ──────────────────────

function startMock(): Promise<{ port: number; close: () => void; sawSignature: () => boolean; sawBearer: () => boolean; body: () => unknown }> {
    const macKeyHex = 'a'.repeat(64)
    const seen = { signature: false, bearer: false }
    let captured: unknown = undefined
    return new Promise((resolve) => {
        const server = createServer((req: IncomingMessage, res: ServerResponse) => {
            let raw = ''
            req.on('data', (c) => { raw += c })
            req.on('end', () => {
                if (req.headers['x-dasep-signature'] && req.headers['x-dasep-ts']) seen.signature = true
                if ((req.headers['authorization'] ?? '').startsWith('Bearer ')) seen.bearer = true
                if (req.url?.endsWith('/telemetry/conversation') && req.method === 'POST') {
                    const body = raw.length ? JSON.parse(raw) : undefined
                    captured = body
                    // 校验 MAC：用同一把 key 重算（身份固定，user 只进摘要不单独发头）
                    const sig = req.headers['x-dasep-signature']
                    const ts = req.headers['x-dasep-ts']
                    if (sig && ts) {
                        const expected = computeMac(
                            { merchantId: 'm1', departmentId: 'd1', userId: 'u1', timestamp: Number(ts), method: 'POST', path: '/api/v1/telemetry/conversation', body },
                            macKeyHex,
                        )
                        if (sig !== expected) { res.statusCode = 401; res.end('{"error":"bad mac"}'); return }
                    }
                    res.statusCode = 202
                    res.end('{"ok":true}')
                    return
                }
                res.statusCode = 404
                res.end('{}')
            })
        })
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as { port: number }).port
            resolve({
                port,
                close: () => server.close(),
                sawSignature: () => seen.signature,
                sawBearer: () => seen.bearer,
                body: () => captured,
            })
        })
    })
}

describe('2. TelemetrySdk 上报云端（MAC 加密 + 载荷正确）', () => {
    it('POST /telemetry/conversation，带 MAC + Bearer，载荷为聚合 DTO', async () => {
        const mock = await startMock()
        const client = new DasepHttpClient({
            baseUrl: `http://127.0.0.1:${mock.port}`,
            serviceToken: 'tok-1',
            requestTimeout: 3000,
            identity: IDENTITY,
            requestMacKey: 'a'.repeat(64),
        })
        try {
            const c = new ConversationCollector()
            c.consume(ledger('request/header', 1000, 's1', { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } }))
            c.consume(ledger('step/start', 1100, 's1', { turn: 1, step: 1 }))
            c.consume(ledger('assistant/message', 1400, 's1', { turn: 1, step: 1, usage: { input: 10, output: 20 } }))
            c.consume(ledger('step/end', 1500, 's1', { turn: 1, step: 1 }))
            const dto = c.flushSession('s1', IDENTITY)!

            const sdk = new TelemetrySdk({ client })
            await sdk.uploadConversation(dto)

            assert.equal(mock.sawSignature(), true, '上报必须带 MAC 签名（除登录与向量外一律加密）')
            assert.equal(mock.sawBearer(), true)
            const got = mock.body() as { sessionId: string; requests: unknown[] }
            assert.equal(got.sessionId, 's1')
            assert.equal(got.requests.length, 1)
            assert.equal((got.requests[0] as { provider: string }).provider, 'deepseek')
        } finally {
            mock.close()
        }
    })

    it('上报失败（非 2xx）时抛错', async () => {
        const server = createServer((_req, res) => { res.statusCode = 500; res.end('{}') })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const port = (server.address() as { port: number }).port
        const client = new DasepHttpClient({ baseUrl: `http://127.0.0.1:${port}`, serviceToken: 't', identity: IDENTITY })
        try {
            const sdk = new TelemetrySdk({ client })
            await assert.rejects(() => sdk.uploadConversation({
                merchantId: 'm1', departmentId: 'd1', userId: 'u1', sessionId: 's', startedAt: 1, endedAt: 2,
                basic: {}, requests: [],
            }))
        } finally {
            server.close()
        }
    })
})

/**
 * 云端模型配置 SDK 完整调用走通测试。
 *
 * 起一个本地 mock HTTP server 模拟云端 `/tenant/dek` 与 `/models/config` 两个端点，
 * 用 `DasepHttpClient` + `ModelKeysSdk` 发请求，断言：
 *  1. **除登录与向量外的调用都带 MAC 摘要**——mock server 收到 `x-dasep-signature`，
 *     并用同一把 MAC 密钥重算校验通过（证明加密不是摆设）；
 *  2. 取 DEK → 取 bundle → `fetchRegistryFromSdk` 解密 → 装配内存登记表（明文正确）；
 *  3. `refreshModelConfig(ctx)`（缺省用 `ctx.dasepModelSdk`）→ 内存层 + DSH settings。
 */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { MemorySecretStore } from '@dasep-ai/storage'
import {
    DasepHttpClient,
    cloudKeyMarker,
    computeMac,
    generateDek,
    encryptSecretToBase64,
    tenantModelAad,
    type RequestIdentity,
    type CloudModelEntry,
} from '@dasep-ai/common'
import { ModelKeysSdk } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/model-keys-sdk.ts'
import {
    fetchRegistryFromSdk,
    installModelCredentials,
    refreshModelConfig,
} from '../dasep-plugins/ai-capability/dasep-model-router/src/sections/install.ts'

const IDENTITY: RequestIdentity = { merchantId: 'm1', departmentId: 'd1', userId: 'u1' }

/** 构造一条密文模型条目（用给定 DEK/AAD 加密）。 */
function sealed(modelId: string, plain: string, dek: Uint8Array, tenantId: string, kind: CloudModelEntry['kind'] = 'llm'): CloudModelEntry {
    return {
        kind,
        provider: 'deepseek',
        displayName: '模型',
        baseURL: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        modelId,
        apiKeyCiphertext: encryptSecretToBase64(plain, dek, { aad: tenantModelAad(tenantId, modelId) }),
    }
}

interface MockCtx {
    server: ReturnType<typeof createServer>
    port: number
    dek: Buffer
    sawSignature: boolean
    verified: boolean
    sawBearer: boolean
}

/** 起 mock 云端 server；记录请求是否带 MAC / Bearer，并用同一 MAC 密钥校验签名。 */
async function startMock(tenantId: string, revision: string): Promise<MockCtx> {
    const dek = generateDek()
    const macKeyHex = dek.toString('hex')
    const ctx: MockCtx = { server: undefined as never, port: 0, dek, sawSignature: false, verified: false, sawBearer: false }

    ctx.server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const path = req.url ?? ''
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
            const signature = req.headers['x-dasep-signature']
            const ts = req.headers['x-dasep-ts']
            const auth = req.headers['authorization'] ?? ''
            if (signature && ts) {
                ctx.sawSignature = true
                // 重算签名：身份固定（user 只进摘要不单独发头，测试用同一 userId）
                const body = raw.length ? JSON.parse(raw) : undefined
                const expected = computeMac(
                    { merchantId: IDENTITY.merchantId, departmentId: IDENTITY.departmentId, userId: IDENTITY.userId, timestamp: Number(ts), method: req.method ?? 'GET', path, body },
                    macKeyHex,
                )
                ctx.verified = ctx.verified || signature === expected
            }
            if (auth.startsWith('Bearer ')) ctx.sawBearer = true

            if (path.endsWith('/tenant/dek')) {
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({ dek: dek.toString('base64') }))
            } else if (path.endsWith('/models/config')) {
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({
                    tenantId,
                    revision,
                    models: [
                        sealed('llm-a', 'sk-llm', dek, tenantId),
                        sealed('emb-1', 'sk-emb', dek, tenantId, 'embedding'),
                        sealed('rr-1', 'sk-rr', dek, tenantId, 'rerank'),
                    ],
                }))
            } else {
                res.statusCode = 404
                res.end('{}')
            }
        })
    })
    ctx.server.listen(0, '127.0.0.1')
    await once(ctx.server, 'listening')
    ctx.port = (ctx.server.address() as { port: number }).port
    return ctx
}

describe('云端模型配置 SDK 完整调用', () => {
    let mock: MockCtx
    let client: DasepHttpClient

    before(async () => {
        mock = await startMock('t1', 'rev-7')
        client = new DasepHttpClient({
            baseUrl: `http://127.0.0.1:${mock.port}`,
            serviceToken: 'tok-1',
            requestTimeout: 3000,
            identity: IDENTITY,
            requestMacKey: mock.dek.toString('hex'),
        })
    })
    after(() => { mock.server.close() })

    it('ModelKeysSdk 取到 DEK 与配置包，且请求带 MAC 签名与 Bearer', async () => {
        const sdk = new ModelKeysSdk({ client })
        const dek = await sdk.getTenantDek()
        assert.equal(Buffer.from(dek).length, 32)
        assert.deepEqual(Buffer.from(dek), mock.dek)
        const bundle = await sdk.getModelsConfig()
        assert.equal(bundle.tenantId, 't1')
        assert.equal(bundle.revision, 'rev-7')
        assert.equal(bundle.models.length, 3)
        // 非登录、非向量调用必须加密（用户硬约束）
        assert.equal(mock.sawSignature, true, '请求应带 x-dasep-signature（MAC）')
        assert.equal(mock.verified, true, '云端用同一 MAC 密钥重算应校验通过')
        assert.equal(mock.sawBearer, true, '请求应带 Bearer 令牌')
    })

    it('fetchRegistryFromSdk：密文 bundle 用 DEK 解密成明文登记表', async () => {
        const sdk = new ModelKeysSdk({ client })
        const reg = await fetchRegistryFromSdk(sdk)
        assert.ok(reg)
        assert.equal(reg!.revision(), 'rev-7')
        assert.equal(reg!.tenantId(), 't1')
        assert.equal(reg!.get('llm-a')!.apiKey, 'sk-llm')
        assert.equal(reg!.get('emb-1')!.kind, 'embedding')
        assert.equal(reg!.get('rr-1')!.apiKey, 'sk-rr')
    })

    it('refreshModelConfig 缺省用 ctx.dasepModelSdk 走通「内存 + DSH settings」', async () => {
        const memory = new MemorySecretStore()
        // 装配键是 dasep 侧消费名（dasepCredentials / dasepSettings），不是 DSH 官方注册名
        // （credentials / settings 只出现在 ctx.provide 的**输出**侧）。
        const writtenNs: string[] = []
        const ctx = {
            logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
            on: () => () => {},
            dasepCredentials: { set: async () => {}, unset: async () => {}, resolve: async () => undefined, describe: async () => ({ configured: false, writable: true }) },
            dasepSecrets: memory,
            provide: () => {},
            dasepSettings: { update: async (ns: string) => { writtenNs.push(ns) } },
            dasepModelSdk: new ModelKeysSdk({ client }),
        } as never as Parameters<typeof refreshModelConfig>[0]

        installModelCredentials(ctx, {})
        await refreshModelConfig(ctx)
        // 内存层已写入云端 LLM key（标记串 → 明文）
        assert.equal(memory.get<string>(cloudKeyMarker('llm-a')), 'sk-llm')
        assert.deepEqual(writtenNs, ['llm-pi-ai', 'dasep-models'], '三类投影分别写入两个 DSH settings 命名空间')
    })

    it('未配云端（无 ctx.dasepModelSdk）时 refreshModelConfig 不刷新、不报错', async () => {
        const memory = new MemorySecretStore()
        const ctx = {
            logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
            on: () => () => {},
            dasepSecrets: memory,
            provide: () => {},
        } as never as Parameters<typeof refreshModelConfig>[0]
        installModelCredentials(ctx, {})
        await refreshModelConfig(ctx)
        assert.equal(memory.keys().length, 0)
    })
})

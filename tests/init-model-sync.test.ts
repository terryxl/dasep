import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    encryptSecretToBase64,
    generateDek,
    tenantModelAad,
    type DasepContext,
    type DasepModelConfigSdk,
} from '@dasep-ai/common'
import { createMemorySecretStore } from '../dasep-storage/src/secret/factory.ts'
import { initSession, classifyModelSyncError } from '../host/init.ts'

function makeCtx(): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        dasepSecrets: createMemorySecretStore(),
    } as unknown as DasepContext
}

/** 构造一个可真正解密成功的云端模型 SDK（DEK + 真实 base64 信封）。 */
function makeSdk(mode: 'ok' | 'dek-fail' = 'ok'): DasepModelConfigSdk {
    const dek = generateDek()
    return {
        getTenantDek: async () => {
            if (mode === 'dek-fail') throw new Error('fetch failed: connect ECONNREFUSED 127.0.0.1')
            return dek
        },
        getModelsConfig: async () => ({
            tenantId: 't1',
            revision: 'r1',
            models: [
                {
                    kind: 'llm',
                    modelId: 'm1',
                    provider: 'p',
                    displayName: 'P',
                    api: 'openai',
                    baseURL: 'http://x',
                    model: 'gpt-4o',
                    apiKeyCiphertext: encryptSecretToBase64('secret-key', dek, {
                        aad: tenantModelAad('t1', 'm1'),
                    }),
                    contextWindow: 128000,
                    maxTokens: 8192,
                    extra: {},
                },
            ],
        }),
    }
}

test('initSession：模型配置拉取成功 → modelSync 记录 revision/applied，并落位 ctx.dasepModels', async () => {
    const ctx = makeCtx()
    ctx.dasepModelSdk = makeSdk('ok')

    const res = await initSession(ctx)

    assert.equal(res.modelRefreshed, true)
    assert.ok(res.modelSync)
    assert.equal(res.modelSync!.ok, true)
    assert.equal(res.modelSync!.applied, true)
    assert.equal(res.modelSync!.revision, 'r1')
    assert.equal(res.modelSync!.tenantId, 't1')
    assert.ok(res.modelSync!.syncedAt > 0)
    // 落位 ctx.dasepModels（embedding / rerank 云端源此后可用）
    assert.ok(ctx.dasepModels)
    assert.equal(ctx.dasepModels!.revision(), 'r1')
    // 解密正确（明文 Key 已进内存 registry）
    assert.equal(ctx.dasepModels!.get('m1')?.apiKey, 'secret-key')
    assert.ok(res.steps.includes('model-config'))
    assert.equal(res.errors.length, 0)
})

test('initSession：模型配置拉取失败（网络）→ modelSync 记 errorKind=NETWORK、不阻断其它步骤', async () => {
    const ctx = makeCtx()
    ctx.dasepModelSdk = makeSdk('dek-fail')

    const res = await initSession(ctx)

    assert.equal(res.modelRefreshed, false)
    assert.ok(res.modelSync)
    assert.equal(res.modelSync!.ok, false)
    assert.equal(res.modelSync!.applied, false)
    assert.equal(res.modelSync!.errorKind, 'NETWORK')
    // 记入 errors，但不阻断（授权 / 权限 / 遥测仍走完）
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0]!.step, 'model-config')
    assert.ok(res.steps.includes('authorization:skip'))
    assert.ok(res.steps.includes('telemetry'))
})

test('initSession：单机（无模型 SDK）→ model-config:skip，modelSync 不存在', async () => {
    const ctx = makeCtx()
    const res = await initSession(ctx)
    assert.ok(res.steps.includes('model-config:skip'))
    assert.equal(res.modelSync, undefined)
    assert.equal(res.modelRefreshed, false)
})

test('classifyModelSyncError：按消息分类 AUTH_FAILED / NETWORK / MALFORMED / UNKNOWN', () => {
    assert.equal(classifyModelSyncError(new Error('decrypt failed: AUTH_FAILED')), 'AUTH_FAILED')
    assert.equal(classifyModelSyncError(new Error('fetch failed: ECONNREFUSED')), 'NETWORK')
    assert.equal(classifyModelSyncError(new Error('Unexpected token in JSON at position 5')), 'MALFORMED')
    assert.equal(classifyModelSyncError(new Error('boom')), 'UNKNOWN')
})

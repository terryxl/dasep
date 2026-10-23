import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createModelRegistry, type DasepContext, type DasepModelProfile } from '@dasep-ai/common'
import { refreshModelConfig } from '../dasep-plugins/ai-capability/dasep-model-router/src/sections/install.ts'

function makeRegistry(revision: string) {
    return createModelRegistry([makeLlm()], revision, 't1')
}
function makeLlm(): DasepModelProfile {
    return {
        kind: 'llm',
        modelId: 'm1',
        provider: 'p',
        displayName: 'P',
        api: 'openai',
        baseURL: 'http://x',
        model: 'gpt-4o',
        apiKey: 'secret-key',
        contextWindow: 128000,
        maxTokens: 8192,
        extra: {},
    }
}
function makeCtx(): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        dasepSecrets: { get() {}, set() {}, delete() {}, clearAll() {} },
    } as unknown as DasepContext
}
/** settings 替身：只数 update 调用（writeLlmProjection 写投影的唯一入口）。 */
function makeSettings(): DasepContext['dasepSettings'] & { writes: number } {
    const s: Record<string, unknown> = { writes: 0 }
    return new Proxy(s, {
        get: (t, k) => (k === 'writes' ? t.writes : undefined),
        set: (t, k, v) => ((t as Record<string, unknown>)[k] = v, true),
        apply: undefined as unknown,
    }) as DasepContext['dasepSettings']
}

test('refreshModelConfig 幂等：同 revision 整包跳过、revision 变则应用', async () => {
    const ctx = makeCtx()
    // 一次「应用」= 写两个命名空间（llm-pi-ai 的 providers + dasep-models 的 models）。
    const nsWrites: string[] = []
    ctx.dasepSettings = {
        update: async (ns: string) => { nsWrites.push(ns) },
    } as unknown as DasepContext['dasepSettings']

    // 首次：无 baseline → 应用并落位 ctx.dasepModels
    const r1 = await refreshModelConfig(ctx, { fetchRegistry: async () => makeRegistry('v1') })
    assert.equal(r1?.applied, true)
    assert.equal(r1?.revision, 'v1')
    assert.equal(r1?.tenantId, 't1')
    assert.ok(ctx.dasepModels)
    assert.equal(ctx.dasepModels!.revision(), 'v1')
    assert.deepEqual(nsWrites, ['llm-pi-ai', 'dasep-models'])

    // 二次：同 revision → 跳过，不重写投影、不换引用
    const before = ctx.dasepModels
    const r2 = await refreshModelConfig(ctx, { fetchRegistry: async () => makeRegistry('v1') })
    assert.equal(r2?.applied, false)
    assert.equal(r2?.revision, 'v1')
    assert.equal(ctx.dasepModels, before) // 引用未换
    assert.equal(nsWrites.length, 2) // 投影未重写

    // 三次：revision 变化 → 应用
    const r3 = await refreshModelConfig(ctx, { fetchRegistry: async () => makeRegistry('v2') })
    assert.equal(r3?.applied, true)
    assert.equal(ctx.dasepModels!.revision(), 'v2')
    assert.equal(nsWrites.length, 4)
})

test('refreshModelConfig：空 revision（未启用版本管理）不跳过、每次都应用', async () => {
    const ctx = makeCtx()
    const r1 = await refreshModelConfig(ctx, { fetchRegistry: async () => createModelRegistry([makeLlm()], '', 't1') })
    assert.equal(r1?.applied, true)
    const r2 = await refreshModelConfig(ctx, { fetchRegistry: async () => createModelRegistry([makeLlm()], '', 't1') })
    assert.equal(r2?.applied, true) // revision 空 → 不作幂等判定
})

test('refreshModelConfig：bundle 空 → ok:false；无 fetch → undefined', async () => {
    const ctx = makeCtx()
    const r = await refreshModelConfig(ctx, { fetchRegistry: async () => undefined })
    assert.equal(r?.ok, false)
    assert.equal(r?.applied, false)
    assert.ok(r?.syncedAt > 0)

    // 无 sdk 且未传 fetchRegistry → 本次不刷新（本地单机）
    const r2 = await refreshModelConfig(makeCtx(), {})
    assert.equal(r2, undefined)
})

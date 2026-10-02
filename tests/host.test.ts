import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DasepContext, IMemorySecretStore } from 'dasep-common'
import { encryptSecretToBase64, generateDek, tenantModelAad } from 'dasep-common'
import { bootstrapDasepContext, detectEmbeddingSource } from '../host/bootstrap.ts'
import { initSession } from '../host/init.ts'
import { createConfigService } from '../dasep-storage/src/config/factory.ts'

function makeCtx(overrides: Record<string, unknown> = {}): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: () => () => {},
        emit: () => {},
        ...overrides,
    } as unknown as DasepContext
}

/** 构造一个可真正解密成功的云端模型 SDK（真实 base64 信封，revision='r1'）。 */
function makeModelSdk(): unknown {
    const dek = generateDek()
    return {
        getTenantDek: async () => dek,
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

function tmpDir() {
    return mkdtempSync(join(tmpdir(), 'dasep-host-'))
}

// ── bootstrapDasepContext ────────────────────────────────────────────────

test('bootstrap：注入 dasepSecrets（内存机密存储）', async () => {
    const ctx = makeCtx()
    const created = await bootstrapDasepContext(ctx, { uiWs: false,  secrets: true })
    assert.ok(ctx.dasepSecrets)
    assert.ok(created.dasepSecrets)
    // 真能 set/get（IMemorySecretStore 语义）
    const s = ctx.dasepSecrets as IMemorySecretStore
    s.set('k', 'v')
    assert.equal(s.get('k'), 'v')
})

test('bootstrap：注入 dasepConfig（JsonConfigStore，可读写 app section）', async () => {
    const ctx = makeCtx()
    await bootstrapDasepContext(ctx, { uiWs: false,  configDir: tmpDir() })
    assert.ok(ctx.dasepConfig)
    await ctx.dasepConfig!.set('app.x', 1)
    assert.equal(await ctx.dasepConfig!.get('app.x'), 1)
})

test('bootstrap：注入 dasepAuthorizationSnapshot', async () => {
    const ctx = makeCtx()
    const created = await bootstrapDasepContext(ctx, { uiWs: false,  authorizationSnapshotDir: tmpDir() })
    assert.ok(ctx.dasepAuthorizationSnapshot)
    assert.ok(created.dasepAuthorizationSnapshot)
})

test('bootstrap：注入 dasepPluginAdmin', async () => {
    const ctx = makeCtx()
    const admin = {
        list: async () => [{ id: 'dasep-rbac', enabled: true, running: true }],
        enable: async () => {},
        disable: async () => {},
    }
    await bootstrapDasepContext(ctx, { uiWs: false,  pluginAdmin: admin })
    assert.equal(ctx.dasepPluginAdmin, admin)
    assert.equal((await ctx.dasepPluginAdmin!.list()).length, 1)
})

test('bootstrap：不传 configDir 则不注入 dasepConfig（单机精简）', async () => {
    const ctx = makeCtx()
    await bootstrapDasepContext(ctx, { uiWs: false, })
    assert.equal(ctx.dasepConfig, undefined)
})

test('bootstrap：幂等——二次调用不覆盖已注入实例', async () => {
    const ctx = makeCtx()
    const created1 = await bootstrapDasepContext(ctx, { uiWs: false,  configDir: tmpDir() })
    const c1 = ctx.dasepConfig
    const created2 = await bootstrapDasepContext(ctx, { uiWs: false,  configDir: tmpDir() })
    assert.equal(ctx.dasepConfig, c1) // 不被第二个覆盖
    assert.equal(created2.dasepConfig, undefined) // 未新建
    void created1
})

test('bootstrap：注入 dasepVectors（配了外置 embedding → 本地真建 active，双句柄 + 合并召回）', async () => {
    const ctx = makeCtx()
    const created = await bootstrapDasepContext(ctx, { uiWs: false, 
        vectors: {
            dbPath: join(tmpDir(), 'vec.db'),
            local: { collection: 'kv', dimensions: 4 },
            // 有 embedding 源（本地外置接口）→ 本地库启用
            embedding: { kind: 'external', baseUrl: 'http://127.0.0.1:9999' },
        },
    })
    const v = ctx.dasepVectors!
    assert.ok(created.dasepVectors)
    // 本地句柄 active（有 embedding 源）；云端未接 SaaS → inactive 空句柄（单机版即如此）
    assert.equal(v.local.capabilities.active, true)
    assert.equal(v.cloud.capabilities.active, false)
    // 本地真能写 + 合并召回
    await v.local.upsert([
        { id: 'a', vector: [1, 0, 0, 0], text: 'hello' },
        { id: 'b', vector: [0.9, 0, 0, 0], text: 'hi' },
    ])
    const hits = await v.query({ vector: [1, 0, 0, 0], limit: 2 })
    assert.equal(hits.length, 2)
    assert.equal(hits[0]!.source, 'local') // 只有本地命中，source 标 local
    assert.ok(hits.some((h) => h.id === 'a'))
    await v.close()
})

test('bootstrap：vectors 无 embedding 源 → 本地库 inactive（单机缺省不装库，显式降级）', async () => {
    const ctx = makeCtx()
    // 空配置目录：embedding.external 为 null、saas.baseUrl 空 → 无 embedding 源
    await bootstrapDasepContext(ctx, { uiWs: false, 
        configDir: tmpDir(),
        vectors: {
            dbPath: join(tmpDir(), 'vec.db'),
            local: { collection: 'kv', dimensions: 4 },
        },
    })
    const v = ctx.dasepVectors!
    // 本地句柄仍存在（不判空），但 active:false——写入不生效、检索恒空，reason 说明未配 embedding
    assert.equal(v.local.capabilities.active, false)
    assert.equal(v.cloud.capabilities.active, false)
    const hits = await v.query({ vector: [1, 0, 0, 0] })
    assert.equal(hits.length, 0)
    // reason 显式声明（安静降级但可被状态面展示）
    const localDesc = v.describeBackends().find((b) => b.side === 'local')
    assert.equal(localDesc!.active, false)
    await v.close()
})

test('bootstrap：不传 vectors 则不注入 dasepVectors（单机精简可省略）', async () => {
    const ctx = makeCtx()
    await bootstrapDasepContext(ctx, { uiWs: false, })
    assert.equal(ctx.dasepVectors, undefined)
})

// ── detectEmbeddingSource：本机优先判定 ───────────────────────────────────

function writeAppJson(dir: string, cfg: Record<string, unknown>) {
    writeFileSync(join(dir, 'app.json'), JSON.stringify(cfg, null, 2))
}

test('detectEmbeddingSource：本机优先——external 与 saas 都配 → 取 external', async () => {
    const dir = tmpDir()
    writeAppJson(dir, {
        embedding: { external: { baseUrl: 'http://local-embed:9999', model: 'e-small', dimensions: 4 } },
        saas: { baseUrl: 'http://127.0.0.1:8787' },
    })
    const src = await detectEmbeddingSource(createConfigService({ configDir: dir }))
    assert.equal(src?.kind, 'external')
    assert.equal((src as { baseUrl?: string }).baseUrl, 'http://local-embed:9999')
    assert.equal((src as { dimensions?: number }).dimensions, 4)
})

test('detectEmbeddingSource：无 external、saas.baseUrl 非空 → cloud', async () => {
    const dir = tmpDir()
    writeAppJson(dir, { saas: { baseUrl: 'http://127.0.0.1:8787' } })
    const src = await detectEmbeddingSource(createConfigService({ configDir: dir }))
    assert.equal(src?.kind, 'cloud')
})

test('detectEmbeddingSource：external 配了但 baseUrl 空 → 视为未配，回落 cloud', async () => {
    const dir = tmpDir()
    writeAppJson(dir, { embedding: { external: { baseUrl: '' } }, saas: { baseUrl: 'http://x' } })
    const src = await detectEmbeddingSource(createConfigService({ configDir: dir }))
    assert.equal(src?.kind, 'cloud')
})

test('detectEmbeddingSource：都无 → undefined（本地库不启用）', async () => {
    const dir = tmpDir()
    writeAppJson(dir, { embedding: { external: null } })
    const src = await detectEmbeddingSource(createConfigService({ configDir: dir }))
    assert.equal(src, undefined)
})

// ── initSession ─────────────────────────────────────────────────────────

test('initSession：单机（无 modelSdk、无 rbac）→ 全部 skip，无 errors', async () => {
    const r = await initSession(makeCtx())
    assert.deepEqual(r.steps, ['model-config:skip', 'authorization:skip', 'permission:skip', 'telemetry'])
    assert.equal(r.modelRefreshed, false)
    assert.equal(r.authorization, undefined)
    assert.deepEqual(r.errors, [])
})

test('initSession：云端（modelSdk + rbac）→ 拉模型、刷授权', async () => {
    const sdk = makeModelSdk()
    const rbac = {
        ready: () => true,
        canUse: () => true,
        refresh: async () => ({ source: 'cloud' as const, degraded: false, count: 3 }),
    }
    const r = await initSession(makeCtx({ dasepModelSdk: sdk, dasepRbac: rbac }))
    assert.deepEqual(r.steps, ['model-config', 'authorization', 'permission:skip', 'telemetry'])
    assert.equal(r.modelRefreshed, true)
    assert.equal(r.authorization!.source, 'cloud')
    assert.deepEqual(r.errors, [])
})

test('initSession：模型 SDK 取 DEK 抛错 → 记入 errors，不阻断授权', async () => {
    const sdk = {
        getTenantDek: async () => { throw new Error('dek fail') },
        getModelsConfig: async () => ({ tenantId: 't1', models: [] }),
    }
    const rbac = {
        ready: () => true,
        canUse: () => true,
        refresh: async () => ({ source: 'snapshot' as const, degraded: true }),
    }
    const r = await initSession(makeCtx({ dasepModelSdk: sdk, dasepRbac: rbac }))
    assert.equal(r.modelRefreshed, false)
    assert.deepEqual(r.errors.map((e) => e.step), ['model-config'])
    assert.equal(r.authorization!.source, 'snapshot') // 授权仍执行
    assert.equal(r.steps.includes('authorization'), true)
})

test('initSession：rbac.refresh 抛错 → 记入 errors', async () => {
    const rbac = { ready: () => true, canUse: () => true, refresh: async () => { throw new Error('rbac fail') } }
    const r = await initSession(makeCtx({ dasepRbac: rbac }))
    assert.deepEqual(r.errors.map((e) => e.step), ['authorization'])
    assert.equal(r.authorization, undefined)
})

test('initSession：仅 modelSdk（无 rbac）→ 模型刷新、授权 skip', async () => {
    const sdk = makeModelSdk()
    const r = await initSession(makeCtx({ dasepModelSdk: sdk }))
    assert.deepEqual(r.steps, ['model-config', 'authorization:skip', 'permission:skip', 'telemetry'])
    assert.equal(r.modelRefreshed, true)
})

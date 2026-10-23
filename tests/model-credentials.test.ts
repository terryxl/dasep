/**
 * 内存凭据桥测试（方案①：MemoryFirstCredentialProvider 包住 credentials-local）。
 *
 * 核心断言：云端统管 Key 走内存层（真值只在内存、只读），用户自配 Key 委托
 * credentials-local；`syncFromRegistry` 随登记表重建内存层；记录半原样透传。
 * 「每请求注入」：`resolve` 现取不缓存，内存登记表更新后下一次请求即拿新明文。
 * 口径见 docs/dasep/dsh-capability.zh.md §2.3.1 / §2.8.1（未决已定为方案①）。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MemorySecretStore } from '@dasep-ai/storage'
import {
    cloudKeyMarker,
    createModelRegistry,
    type DasepContext,
    type DasepModelConfigSdk,
    type DasepModelProfile,
    type CloudModelEntry,
    encryptSecretToBase64,
    generateDek,
    tenantModelAad,
} from '@dasep-ai/common'
import {
    MEMORY_SOURCE,
    MemoryFirstCredentialProvider,
    type CredentialDelegate,
} from '../dasep-plugins/ai-capability/dasep-model-router/src/service/credentials.ts'
import {
    applyModelConfig,
    fetchRegistryFromSdk,
    installModelCredentials,
    refreshModelConfig,
} from '../dasep-plugins/ai-capability/dasep-model-router/src/sections/install.ts'
import {
    projectDasepModels,
    projectLlmRoutes,
    writeDasepModels,
    writeLlmProjection,
} from '../dasep-plugins/ai-capability/dasep-model-router/src/utils/project.ts'

function profile(over: Partial<DasepModelProfile> & { modelId: string }): DasepModelProfile {
    return {
        kind: 'llm',
        provider: 'deepseek',
        displayName: '模型',
        baseURL: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'sk-plain',
        ...over,
    }
}

/**
 * ⚠️ 装配用的服务键是 **`dasepCredentials`**（dasep 侧消费名），不是 `credentials`——
 * `installModelCredentials` 读的是 `ctx.dasepCredentials`；`credentials` 只是
 * `ctx.provide('credentials', provider)` 的**输出**名（给 DSH 官方 llm 消费）。
 * 这里曾经把键名写成「credentials」（漏了 dasep 前缀），导致整个第 6 组断言全部静默失败。
 */

/** 记录半的调用痕迹，验证「原样透传委托」。 */
function recordDelegate() {
    const calls: string[] = []
    const delegate: CredentialDelegate = {
        calls,
        async set(ref, value) { calls.push(`set:${ref}`); this.stored[ref] = value },
        async unset(ref) { calls.push(`unset:${ref}`); delete this.stored[ref] },
        async resolve(ref) { return this.stored[ref] ? { value: this.stored[ref]!, source: 'local' } : undefined },
        async describe(ref) { return { configured: !!this.stored[ref], writable: true } },
        stored: {} as Record<string, string>,
        async readRecord(key) { calls.push(`readRecord:${key}`); return undefined },
        async deleteRecord(key) { calls.push(`deleteRecord:${key}`) },
    }
    return delegate
}

// ── 1. syncFromRegistry：随登记表重建内存层 ─────────────────────────

describe('1. syncFromRegistry 随登记表重建内存层', () => {
    it('三类条目都 → 标记串 → 明文 Key（LLM 由 DSH 取，embedding/rerank 由 dasep RAG 取）', () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        const reg = createModelRegistry([
            profile({ modelId: 'llm-a' }),
            profile({ modelId: 'llm-b', provider: 'qwen' }),
            profile({ modelId: 'emb-1', kind: 'embedding', apiKey: 'sk-emb' }),
            profile({ modelId: 'rr-1', kind: 'rerank', apiKey: 'sk-rr' }),
        ])
        p.syncFromRegistry(reg)
        assert.equal(memory.get<string>(cloudKeyMarker('llm-a')), 'sk-plain')
        assert.equal(memory.get<string>(cloudKeyMarker('llm-b')), 'sk-plain')
        // 三类同源：企业 embedding / rerank 的真 Key 必须在内存层，
        // 否则 dasep 的 RAG 链路按同一条标记串取不到 Key。
        assert.equal(memory.get<string>(cloudKeyMarker('emb-1')), 'sk-emb', 'embedding 也要进内存层')
        assert.equal(memory.get<string>(cloudKeyMarker('rr-1')), 'sk-rr', 'rerank 也要进内存层')
    })

    it('三类都可由 resolve(标记串) 取回真 Key', async () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([
            profile({ modelId: 'emb-1', kind: 'embedding', apiKey: 'sk-emb' }),
        ]))
        const got = await p.resolve(cloudKeyMarker('emb-1'))
        assert.equal(got?.value, 'sk-emb')
        assert.equal(got?.source, MEMORY_SOURCE)
    })

    it('已下线的云端 Key 被清掉（避免陈旧明文驻留）', () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a' })]))
        assert.equal(memory.has(cloudKeyMarker('llm-a')), true)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-b' })]))
        assert.equal(memory.has(cloudKeyMarker('llm-a')), false, '已下线条目应从内存移除')
        assert.equal(memory.has(cloudKeyMarker('llm-b')), true)
    })

    it('内存里的非云端键（如 access_token）不被误删', () => {
        const memory = new MemorySecretStore()
        memory.set('access_token', 'tok')
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([]))
        assert.equal(memory.get('access_token'), 'tok')
    })
})

// ── 2. resolve / describe：云端走内存，自配走委托 ────────────────────

describe('2. resolve 云端走内存、自配走委托', () => {
    it('云端统管 ref 从内存取真 Key，来源标 dasep-memory', async () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a', apiKey: 'sk-secret' })]))
        const r = await p.resolve(cloudKeyMarker('llm-a'))
        assert.deepEqual(r, { value: 'sk-secret', source: MEMORY_SOURCE })
    })

    it('内存缺失的云端 ref 解析为 undefined（未配置），不落到委托', async () => {
        const delegate = recordDelegate()
        const p = new MemoryFirstCredentialProvider(delegate, new MemorySecretStore())
        assert.equal(await p.resolve(cloudKeyMarker('never-synced')), undefined)
        assert.deepEqual(delegate.calls, [], '云端 ref 不应把缺失转成对委托的调用')
    })

    it('用户自配 ref（非标记串）委托 credentials-local', async () => {
        const delegate = recordDelegate()
        delegate.stored['DEEPSEEK_API_KEY'] = 'sk-user'
        const p = new MemoryFirstCredentialProvider(delegate, new MemorySecretStore())
        const r = await p.resolve('DEEPSEEK_API_KEY')
        assert.deepEqual(r, { value: 'sk-user', source: 'local' })
    })

    it('describe：云端统管只读；自配委托', async () => {
        const memory = new MemorySecretStore()
        const delegate = recordDelegate()
        delegate.stored['DEEPSEEK_API_KEY'] = 'sk-user'
        const p = new MemoryFirstCredentialProvider(delegate, memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a' })]))
        const cloud = await p.describe(cloudKeyMarker('llm-a'))
        assert.deepEqual(cloud, { configured: true, writable: false, source: MEMORY_SOURCE })
        assert.equal((await p.describe(cloudKeyMarker('nope')))!.writable, false)
        const self = await p.describe('DEEPSEEK_API_KEY')
        assert.deepEqual(self, { configured: true, writable: true })
    })
})

// ── 2b. 每请求注入：resolve 现取不缓存，内存更新后下一次即生效 ─────────

describe('2b. 每请求注入：resolve 现取不缓存，内存更新后下一次即生效', () => {
    it('连续 resolve 每次都从内存现取，不跨调用缓存', async () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a', apiKey: 'sk-v1' })]))
        const r1 = await p.resolve(cloudKeyMarker('llm-a'))
        const r2 = await p.resolve(cloudKeyMarker('llm-a'))
        assert.equal(r1!.value, 'sk-v1')
        assert.equal(r2!.value, 'sk-v1')
    })

    it('登记表更新（重拉配置）后，下一次 resolve 立即拿到新明文（不缓存旧值）', async () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        // 第一次拉取 v1
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a', apiKey: 'sk-v1' })]))
        assert.equal((await p.resolve(cloudKeyMarker('llm-a')))!.value, 'sk-v1')
        // 云端配置变更，桌面版再次主动拉取并重同步 → 下一次请求注入新明文
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a', apiKey: 'sk-v2' })]))
        assert.equal((await p.resolve(cloudKeyMarker('llm-a')))!.value, 'sk-v2')
    })

    it('模拟 LLM 请求路径：每次请求 resolve 都返回当前内存明文', async () => {
        // DSH provider 每请求调 credentials.resolve(apiKeyEnv)；此处模拟连续三次请求
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a', apiKey: 'sk-req' })]))
        const request = async () => (await p.resolve(cloudKeyMarker('llm-a')))!.value
        assert.equal(await request(), 'sk-req')
        assert.equal(await request(), 'sk-req')
        assert.equal(await request(), 'sk-req')
    })
})

// ── 3. set / unset：云端只读拒绝，自配委托 ─────────────────────────

describe('3. 内存层只读：云端统管 ref 拒绝写入', () => {
    it('set 云端 ref 拒绝，且不写进内存与委托', async () => {
        const delegate = recordDelegate()
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(delegate, memory)
        await assert.rejects(() => p.set(cloudKeyMarker('llm-a'), 'sk-x'))
        assert.equal(memory.has(cloudKeyMarker('llm-a')), false)
        assert.deepEqual(delegate.calls, [], '拒绝时不得偷偷落到委托')
    })

    it('unset 云端 ref 拒绝（同步由 syncFromRegistry 重建）', async () => {
        const p = new MemoryFirstCredentialProvider(recordDelegate(), new MemorySecretStore())
        await assert.rejects(() => p.unset(cloudKeyMarker('llm-a')))
    })

    it('set/unset 自配 ref 委托 credentials-local', async () => {
        const delegate = recordDelegate()
        const p = new MemoryFirstCredentialProvider(delegate, new MemorySecretStore())
        await p.set('DEEPSEEK_API_KEY', 'sk-user')
        assert.equal(delegate.stored['DEEPSEEK_API_KEY'], 'sk-user')
        await p.unset('DEEPSEEK_API_KEY')
        assert.equal(delegate.stored['DEEPSEEK_API_KEY'], undefined)
    })
})

// ── 4. 记录半：原样透传委托 ─────────────────────────────────────────

describe('4. 记录半透传委托', () => {
    it('readRecord/deleteRecord 委托给 credentials-local，不经过内存层', async () => {
        const delegate = recordDelegate()
        const p = new MemoryFirstCredentialProvider(delegate, new MemorySecretStore())
        await p.readRecord('llm-pi-ai/deepseek')
        await p.deleteRecord('llm-pi-ai/deepseek')
        assert.deepEqual(delegate.calls, ['readRecord:llm-pi-ai/deepseek', 'deleteRecord:llm-pi-ai/deepseek'])
    })

    it('委托无记录半时返回空（不抛错）', async () => {
        const delegate: CredentialDelegate = { async set() {}, async unset() {} }
        const p = new MemoryFirstCredentialProvider(delegate, new MemorySecretStore())
        assert.equal(await p.readRecord('x/y'), undefined)
        assert.deepEqual(await p.listRecords(), [])
    })
})

// ── 5. dispose：清空内存明文 ────────────────────────────────────────

describe('5. dispose 清空内存明文', () => {
    it('dispose 后云端 ref 解析为 undefined', async () => {
        const memory = new MemorySecretStore()
        const p = new MemoryFirstCredentialProvider(recordDelegate(), memory)
        p.syncFromRegistry(createModelRegistry([profile({ modelId: 'llm-a' })]))
        assert.equal(memory.has(cloudKeyMarker('llm-a')), true)
        p.dispose()
        assert.equal(await p.resolve(cloudKeyMarker('llm-a')), undefined)
        assert.equal(memory.keys().length, 0)
    })
})

// ── 6. installModelCredentials：装配 + 事件重同步 + 卸载 ────────────

describe('6. installModelCredentials 装配', () => {
    function mockCtx(over: Partial<DasepContext> = {}) {
        const ctx = {
            logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
            on: () => () => {},
            provide: () => {},
            ...over,
        } as DasepContext
        return { ctx }
    }

    it('接缝齐备时注册 credentials 并同步初始登记表', () => {
        const delegate = recordDelegate()
        const provided: Record<string, unknown> = {}
        const memory = new MemorySecretStore()
        const { ctx } = mockCtx({
            dasepCredentials: delegate,
            dasepSecrets: memory,
            provide: (name, svc) => { provided[name] = svc },
            dasepModels: createModelRegistry([profile({ modelId: 'llm-a' })]),
        })
        const installed = installModelCredentials(ctx, {})
        assert.ok(installed)
        assert.equal(provided['credentials'], installed!.provider)
        assert.equal(memory.get<string>(cloudKeyMarker('llm-a')), 'sk-plain')
    })

    it('接缝缺失时返回 undefined 且不注册（本地单机降级）', () => {
        const { ctx } = mockCtx({})
        assert.equal(installModelCredentials(ctx, {}), undefined)
        // 缺 dasepSecrets
        const delegate = recordDelegate()
        const c2 = mockCtx({ dasepCredentials: delegate, provide: () => {} })
        assert.equal(installModelCredentials(c2.ctx, {}), undefined)
    })

    it('applyModelConfig：主动拉取后把新登记表同步到内存层与两个 DSH settings 命名空间', async () => {
        const delegate = recordDelegate()
        const memory = new MemorySecretStore()
        const written: { ns: string; patch: unknown }[] = []
        const { ctx } = mockCtx({
            dasepCredentials: delegate,
            dasepSecrets: memory,
            provide: () => {},
            dasepSettings: { update: async (ns: string, patch: object) => { written.push({ ns, patch }) } },
        })
        installModelCredentials(ctx, {})
        await applyModelConfig(ctx, createModelRegistry([
            profile({ modelId: 'llm-b', apiKey: 'sk-new' }),
            profile({ modelId: 'emb-1', kind: 'embedding', apiKey: 'sk-emb' }),
        ]))
        assert.equal(memory.get<string>(cloudKeyMarker('llm-b')), 'sk-new')
        assert.equal(memory.get<string>(cloudKeyMarker('emb-1')), 'sk-emb', 'embedding Key 也进内存层')
        // 两个命名空间都要写：只写 llm-pi-ai 会让企业 embedding/rerank 在配置面完全不出现
        assert.deepEqual(written.map(w => w.ns), ['llm-pi-ai', 'dasep-models'])
        const llmPatch = written[0]!.patch as { providers: Record<string, unknown> }
        assert.equal(Array.isArray(llmPatch.providers), false)
        const embPatch = written[1]!.patch as { models: { source: string }[] }
        assert.deepEqual(embPatch.models.map(m => m.source), ['cloud'])
    })

    it('refreshModelConfig：桌面版主动调用接口取最新配置并应用', async () => {
        const delegate = recordDelegate()
        const memory = new MemorySecretStore()
        let fetched = 0
        const { ctx } = mockCtx({
            dasepCredentials: delegate,
            dasepSecrets: memory,
            provide: () => {},
        })
        installModelCredentials(ctx, {})
        await refreshModelConfig(ctx, {
            fetchRegistry: async () => {
                fetched += 1
                return createModelRegistry([profile({ modelId: 'llm-c', apiKey: 'sk-refresh' })])
            },
        })
        assert.equal(fetched, 1, '桌面版主动拉取了一次')
        assert.equal(memory.get<string>(cloudKeyMarker('llm-c')), 'sk-refresh')
    })

    it('refreshModelConfig 取不到时不动内存层（空拉取安全）', async () => {
        const delegate = recordDelegate()
        const memory = new MemorySecretStore()
        const { ctx } = mockCtx({ dasepCredentials: delegate, dasepSecrets: memory, provide: () => {} })
        installModelCredentials(ctx, {})
        await refreshModelConfig(ctx, { fetchRegistry: async () => undefined })
        assert.equal(memory.keys().length, 0)
    })

    it('dispose 清空内存并解除已装登记', () => {
        const delegate = recordDelegate()
        const memory = new MemorySecretStore()
        const { ctx } = mockCtx({ dasepCredentials: delegate, dasepSecrets: memory, provide: () => {} })
        const installed = installModelCredentials(ctx, {})
        assert.ok(installed)
        installed!.dispose()
        assert.equal(memory.keys().length, 0, '内存明文已清空')
    })
})

// ── 7. LLM 投影（project.ts）────────────────────────────────────────

describe('7. LLM 路由投影', () => {
    it('projectLlmRoutes 产出 **dict**（route 是 key），且不含密钥、apiKeyEnv 为标记串', () => {
        const reg = createModelRegistry([profile({ modelId: 'llm-a', provider: 'deepseek', api: 'openai-completions' })])
        const proj = projectLlmRoutes(reg)
        // 形状回归：llm-pi-ai 的 providers 是 z.dict(profile)，写成数组会被 resolveProviders 直接抛错。
        assert.equal(Array.isArray(proj), false, 'providers 必须是 dict，不能是数组')
        assert.deepEqual(Object.keys(proj), ['deepseek'])
        assert.equal(proj['deepseek']!.apiKeyEnv, cloudKeyMarker('llm-a'))
        assert.equal(proj['deepseek']!.models[0]!.id, 'deepseek-chat')
        assert.equal(proj['deepseek']!.api, 'openai-completions')
        // 投影里没有真 Key，也没有 provider 字段（route 已经是 key）
        assert.equal('apiKey' in proj['deepseek']!, false)
        assert.equal('provider' in proj['deepseek']!, false)
    })

    it('projectDasepModels 产出 embedding/rerank 条目并标 source=cloud', () => {
        const reg = createModelRegistry([
            profile({ modelId: 'llm-a' }),
            profile({ modelId: 'emb-1', kind: 'embedding', provider: 'bge', model: 'bge-m3', extra: { dimensions: 1024 } }),
            profile({ modelId: 'rr-1', kind: 'rerank', provider: 'bge', model: 'bge-reranker-v2' }),
        ])
        const entries = projectDasepModels(reg)
        assert.equal(entries.length, 2, 'LLM 不进 dasep-models')
        assert.deepEqual(entries.map(e => e.kind), ['embedding', 'rerank'])
        assert.ok(entries.every(e => e.source === 'cloud'))
        assert.equal(entries[0]!.apiKeyEnv, cloudKeyMarker('emb-1'))
        assert.equal(entries[0]!.dimensions, 1024)
        assert.equal(entries[0]!.name, '模型')
        assert.equal(entries[1]!.dimensions, undefined, 'rerank 无维度')
    })

    it('writeLlmProjection 把投影整批写进指定 namespace', async () => {
        let written: { ns: string; patch: unknown } | undefined
        const settings = { update: async (ns: string, patch: object) => { written = { ns, patch } } }
        const reg = createModelRegistry([profile({ modelId: 'llm-a' })])
        await writeLlmProjection(settings as any, projectLlmRoutes(reg), 'llm-pi-ai')
        assert.equal(written!.ns, 'llm-pi-ai')
        assert.deepEqual(written!.patch, { providers: projectLlmRoutes(reg) })
        // 载荷必须是 dict（不是数组）——单独立一条，防住「数组被 merge 静默替换」的老坑
        const patch = written!.patch as { providers: unknown }
        assert.equal(Array.isArray(patch.providers), false)
    })

    it('writeDasepModels 把 embedding/rerank 写进 dasep-models 的 models 数组', async () => {
        let written: { ns: string; patch: unknown } | undefined
        const settings = { update: async (ns: string, patch: object) => { written = { ns, patch } } }
        const entries = projectDasepModels(createModelRegistry([profile({ modelId: 'emb-1', kind: 'embedding' })]))
        await writeDasepModels(settings as any, entries, 'dasep-models')
        assert.equal(written!.ns, 'dasep-models')
        assert.deepEqual(written!.patch, { models: entries })
    })
})

// ── 8. fetchRegistryFromSdk：取 DEK → 取 bundle → 解密 → 装配内存登记表 ──

/** 用指定 DEK/AAD 加密一条模型 Key 密文，构造线上格式条目。 */
function sealed(modelId: string, plain: string, dek: Uint8Array, tenantId: string): CloudModelEntry {
    return {
        kind: 'llm',
        provider: 'deepseek',
        displayName: '模型',
        baseURL: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        modelId,
        apiKeyCiphertext: encryptSecretToBase64(plain, dek, { aad: tenantModelAad(tenantId, modelId) }),
    }
}

describe('8. fetchRegistryFromSdk 解密装配内存登记表', () => {
    it('三类模型密文用 DEK 解密成明文，revision/tenantId 透传', async () => {
        const dek = generateDek()
        const sdk: DasepModelConfigSdk = {
            getTenantDek: async () => dek,
            getModelsConfig: async () => ({
                tenantId: 't1',
                revision: 'rev-9',
                models: [
                    sealed('llm-a', 'sk-llm', dek, 't1'),
                    { ...sealed('emb-1', 'sk-emb', dek, 't1'), kind: 'embedding' },
                    { ...sealed('rr-1', 'sk-rr', dek, 't1'), kind: 'rerank' },
                ],
            }),
        }
        const reg = await fetchRegistryFromSdk(sdk)
        assert.ok(reg, '返回装配好的登记表')
        assert.equal(reg!.revision(), 'rev-9')
        assert.equal(reg!.tenantId(), 't1')
        assert.equal(reg!.get('llm-a')!.apiKey, 'sk-llm')
        assert.equal(reg!.get('emb-1')!.kind, 'embedding')
        assert.equal(reg!.get('emb-1')!.apiKey, 'sk-emb')
        assert.equal(reg!.get('rr-1')!.apiKey, 'sk-rr')
    })

    it('AAD 不匹配（密文被搬到别的模型）解密抛 AUTH_FAILED', async () => {
        const dek = generateDek()
        const wrong = encryptSecretToBase64('sk-x', dek, { aad: tenantModelAad('t1', 'other-model') })
        const sdk: DasepModelConfigSdk = {
            getTenantDek: async () => dek,
            getModelsConfig: async () => ({
                tenantId: 't1',
                revision: 'r',
                models: [{ ...sealed('llm-a', 'sk', dek, 't1'), apiKeyCiphertext: wrong }],
            }),
        }
        await assert.rejects(
            () => fetchRegistryFromSdk(sdk),
            (e: unknown) => (e as { code?: string }).code === 'AUTH_FAILED',
        )
    })

    it('bundle 无模型返回 undefined（空拉取安全）', async () => {
        const sdk: DasepModelConfigSdk = {
            getTenantDek: async () => generateDek(),
            getModelsConfig: async () => ({ tenantId: 't1', revision: 'r', models: [] }),
        }
        assert.equal(await fetchRegistryFromSdk(sdk), undefined)
    })

    it('getTenantDek 失败原样上抛（桌面版应显式报错、不静默回落）', async () => {
        const boom = new Error('network down')
        const sdk: DasepModelConfigSdk = {
            getTenantDek: async () => { throw boom },
            getModelsConfig: async () => ({ tenantId: 't1', revision: 'r', models: [] }),
        }
        await assert.rejects(() => fetchRegistryFromSdk(sdk), (e: unknown) => e === boom)
    })
})

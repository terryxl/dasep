import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { DshSettingsService, DasepSettingsPathOp, DshDasepModelEntry, DshLlmProviderProfile } from '@dasep-ai/common'
import {
    DEFAULT_LLM_NS,
    DEFAULT_DASEP_MODELS_NS,
    writeLlmProjection,
    writeDasepModels,
} from '../dasep-plugins/ai-capability/dasep-model-router/src/utils/project.ts'

/** 一次写入记录：mutate 的 path ops 或 update 的整批 patch。 */
interface Sink {
    ops: { ns: string; ops: readonly DasepSettingsPathOp[] }[]
    updates: { ns: string; patch: object }[]
}

/** settings 替身：describe 回读给定 user 层；mutate / update 记录调用。 */
function mockSettings(view: Record<string, { user?: unknown }>, sink: Sink): DshSettingsService {
    return {
        update: async (ns: string, patch: object) => { sink.updates.push({ ns, patch }) },
        replace: async () => {},
        mutate: async (ns: string, ops: readonly DasepSettingsPathOp[]) => { sink.ops.push({ ns, ops }) },
        describe: () => Object.entries(view).map(([ns, v]) => ({ ns, user: v.user })),
    } as unknown as DshSettingsService
}

function profile(apiKeyEnv: string): DshLlmProviderProfile {
    return { displayName: 'x', baseURL: 'http://x', models: [{ id: 'm' }], apiKeyEnv }
}

test('writeLlmProjection：保留本地 route、覆盖云端 route、回收未下发的云端 route', async () => {
    const sink: Sink = { ops: [], updates: [] }
    const settings = mockSettings({
        [DEFAULT_LLM_NS]: {
            user: {
                providers: {
                    'local-a': profile('LOCAL_A_API_KEY'),      // 用户自配 → 不该动
                    'cloud-b': profile('DASEP_CLOUD_LLM_B'),    // 云端，本次仍下发 → 覆盖
                    'cloud-c': profile('DASEP_CLOUD_LLM_C'),    // 云端，本次未下发 → 回收
                },
            },
        },
    }, sink)

    await writeLlmProjection(settings, {
        'cloud-b': profile('DASEP_CLOUD_LLM_B'),
        'cloud-d': profile('DASEP_CLOUD_LLM_D'),            // 云端新增 → set
    })

    assert.equal(sink.updates.length, 0, '有读面时必须走 mutate，不走整批 update')
    assert.equal(sink.ops.length, 1)
    const ops = sink.ops[0].ops
    assert.deepEqual(
        ops.map((o) => `${o.op}:${o.path.join('.')}`).sort(),
        ['set:providers.cloud-b', 'set:providers.cloud-d', 'unset:providers.cloud-c'],
    )
    assert.ok(!ops.some((o) => o.path.join('.') === 'providers.local-a'), '本地 route 不得产生任何 op')
})

test('writeLlmProjection：读面缺失时退整批 update，但仍按上一份登记表回收下线 route', async () => {
    const sink: Sink = { ops: [], updates: [] }
    const settings = { update: async (ns: string, patch: object) => { sink.updates.push({ ns, patch }) } } as unknown as DshSettingsService

    await writeLlmProjection(settings, { 'cloud-b': profile('DASEP_CLOUD_LLM_B') }, DEFAULT_LLM_NS, ['cloud-b', 'cloud-c'])

    // 无 mutate → 退整批 update（保证云端条目落位），回收靠 m下发的 route 与 update 合并共同兜底
    assert.equal(sink.updates.length, 1)
    assert.equal(sink.updates[0].ns, DEFAULT_LLM_NS)
})

test('writeDasepModels：保留本地条目、整组替换云端条目（下线的云端条目被回收）', async () => {
    const sink: Sink = { ops: [], updates: [] }
    const local: DshDasepModelEntry = { kind: 'embedding', source: 'local', name: '本地', provider: 'p', model: 'm' }
    const cloudOld: DshDasepModelEntry = { kind: 'embedding', source: 'cloud', name: '旧云', provider: 'c', model: 'old', apiKeyEnv: 'DASEP_CLOUD_EMB_OLD' }
    const cloudDead: DshDasepModelEntry = { kind: 'rerank', source: 'cloud', name: '下线', provider: 'c', model: 'dead', apiKeyEnv: 'DASEP_CLOUD_RR_DEAD' }
    const settings = mockSettings({
        [DEFAULT_DASEP_MODELS_NS]: { user: { models: [local, cloudOld, cloudDead] } },
    }, sink)

    const cloudNew: DshDasepModelEntry = { kind: 'embedding', source: 'cloud', name: '新云', provider: 'c', model: 'new', apiKeyEnv: 'DASEP_CLOUD_EMB_NEW' }
    await writeDasepModels(settings, [cloudNew])

    assert.equal(sink.updates.length, 0)
    assert.equal(sink.ops.length, 1)
    const setOp = sink.ops[0].ops[0]
    assert.equal(setOp.op, 'set')
    assert.deepEqual(setOp.path, ['models'])
    const written = (setOp as { value: DshDasepModelEntry[] }).value
    // 本地条目保留在最前；云端整组替换为最新（cloudOld / cloudDead 都不见了）
    assert.deepEqual(written, [local, cloudNew])
})

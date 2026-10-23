import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DasepContext, IDasepFacade } from '@dasep-ai/common'
import { JsonConfigStore } from '../dasep-storage/src/config/json-config-store.ts'
import { createFacade } from '../dasep-plugins/foundation/dasep-manager/src/service/facade.ts'

function makeCtx(overrides: Record<string, unknown> = {}): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: () => () => {},
        emit: () => {},
        ...overrides,
    } as unknown as DasepContext
}

function tmpStore() {
    return new JsonConfigStore(mkdtempSync(join(tmpdir(), 'dasep-facade-')))
}

test('getGlobalOverrideConfig：无 store 时返回静态 feature_flags 打底', async () => {
    const ctx = makeCtx()
    const facade = createFacade(ctx, { featureFlags: { guardrail: true } })
    assert.deepEqual(await facade.getGlobalOverrideConfig(), { guardrail: true })
})

test('getGlobalOverrideConfig：有 store 时 app_config 覆盖静态（后者优先）', async () => {
    const store = tmpStore()
    // 全局覆写配置 = app section 顶层平铺对象（与 setGlobalOverrideConfig.write('app', cfg) 同口径）
    await store.write('app', { guardrail: false, telemetry: true })
    const ctx = makeCtx({ dasepConfig: store })
    const facade = createFacade(ctx, { featureFlags: { guardrail: true, limit: 10 } })
    const cfg = await facade.getGlobalOverrideConfig()
    assert.equal(cfg.guardrail, false) // store 覆盖
    assert.equal(cfg.telemetry, true)
    assert.equal(cfg.limit, 10) // 静态保留
})

test('setGlobalOverrideConfig：整块写 app_config 可读回', async () => {
    const store = tmpStore()
    const ctx = makeCtx({ dasepConfig: store })
    const facade = createFacade(ctx)
    await facade.setGlobalOverrideConfig({ guardrail: true, limit: 5 })
    assert.deepEqual(await store.read('app'), { guardrail: true, limit: 5 })
})

test('setGlobalOverrideConfig：无 store 降级为空操作（不抛）', async () => {
    const facade = createFacade(makeCtx())
    await assert.doesNotReject(() => facade.setGlobalOverrideConfig({ x: 1 }))
})

test('getPluginControlState：经 dasepPluginAdmin.list 映射为 {id: enabled}', async () => {
    const ctx = makeCtx({
        dasepPluginAdmin: {
            list: async () => [
                { id: 'dasep-rbac', enabled: true, running: true },
                { id: 'dasep-janitor', enabled: false, running: false },
            ],
            enable: async () => {},
            disable: async () => {},
        },
    })
    const facade = createFacade(ctx)
    assert.deepEqual(await facade.getPluginControlState(), {
        'dasep-rbac': true,
        'dasep-janitor': false,
    })
})

test('getPluginControlState：无 dasepPluginAdmin → 返回空（判空降级）', async () => {
    const facade = createFacade(makeCtx())
    assert.deepEqual(await facade.getPluginControlState(), {})
})

test('setPluginControlState：按 enabled 调 enable/disable', async () => {
    const calls: string[] = []
    const ctx = makeCtx({
        dasepPluginAdmin: {
            list: async () => [],
            enable: async (id: string) => calls.push(`enable:${id}`),
            disable: async (id: string) => calls.push(`disable:${id}`),
        },
    })
    const facade = createFacade(ctx)
    await facade.setPluginControlState({ 'dasep-rbac': true, 'dasep-audit': false })
    assert.deepEqual(calls, ['enable:dasep-rbac', 'disable:dasep-audit'])
})

test('acceptTelemetryEvent：有采集器则转发', async () => {
    const seen: unknown[] = []
    const ctx = makeCtx({
        dasepTelemetry: { accept: (e: unknown) => void seen.push(e) },
    })
    const facade = createFacade(ctx)
    const ev = { eventType: 'turn', timestamp: 1, payload: {} }
    await facade.acceptTelemetryEvent(ev)
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0], ev)
})

test('acceptTelemetryEvent：无采集器 → 丢弃不抛（降级）', async () => {
    const facade = createFacade(makeCtx())
    await assert.doesNotReject(() =>
        facade.acceptTelemetryEvent({ eventType: 'turn', timestamp: 1, payload: {} }),
    )
})

test('telemetry 开关语义：facade 不代开关，enable_telemetry 由 manager config 控制', () => {
    // 契约上 acceptTelemetryEvent 只管转发；总开关在 dasep-manager 的 config 侧
    const facade: IDasepFacade = createFacade(makeCtx())
    assert.equal(typeof facade.acceptTelemetryEvent, 'function')
})

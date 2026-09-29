import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import type { DasepContext, ILogEntry, ILogSink } from 'dasep-common'
import { loadPlugins, injectPluginLogger, parsePluginManifest, resolvePluginEntry } from '../dasep-host/loader.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url)) // E:\Project\dasep\
const PATCH_TEXT = readFileSync(join(REPO, 'dasep.patch.yml'), 'utf8')

function makeMockCtx(overrides: Record<string, unknown> = {}): DasepContext {
    return {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        on: () => () => {},
        emit: () => {},
        plugin: async () => {},
        ...overrides,
    } as unknown as DasepContext
}

// ── parsePluginManifest ──────────────────────────────────────────────────

test('parsePluginManifest：解析真实 dasep.patch.yml → 36 个插件', () => {
    const rows = parsePluginManifest(PATCH_TEXT)
    assert.equal(rows.length, 36)
    assert.deepEqual(rows[0], { id: 'dasep-store-sql', name: './dasep-plugins/persistence/dasep-store-sql' })
    const ids = rows.map((r) => r.id)
    assert.ok(ids.includes('dasep-manager'))
    assert.ok(ids.includes('dasep-skill-guard'))
    assert.ok(ids.includes('dasep-connector-mcp'))
    // 注释与空行被跳过：不应出现注释内容
    assert.ok(!ids.includes('insert'))
    assert.ok(!ids.includes('持久化'))
})

test('parsePluginManifest：容错——无 name 的 id 行被忽略，无 id 的 name 行被忽略', () => {
    const text = [
        '- insert:',
        '    - id: a',
        '      name: \'./p/a\'',
        '    - id: orphan', // 无 name
        '      extra: x',
        '    - name: \'./p/nameless\'', // 无 id
        '      id: b',
        '',
    ].join('\n')
    const rows = parsePluginManifest(text)
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0], { id: 'a', name: './p/a' })
})

// ── resolvePluginEntry ──────────────────────────────────────────────────

test('resolvePluginEntry：dasep-manager 命中 dist（build 产物存在）', () => {
    const e = resolvePluginEntry(REPO, './dasep-plugins/foundation/dasep-manager')
    assert.ok(e)
    assert.equal(e!.entry, 'dist')
    assert.ok(e!.specifier.endsWith('plugins/foundation/dasep-manager/dist/index.js'))
})

test('resolvePluginEntry：不存在的插件 → undefined', () => {
    assert.equal(resolvePluginEntry(REPO, './dasep-plugins/foundation/does-not-exist'), undefined)
})

// ── loadPlugins（mock ctx）──────────────────────────────────────────────

test('loadPlugins：真实 manifest 全量挂载到 mock ctx → 36 个 ok，config 透传', async () => {
    const recorded: { name: string; config: unknown }[] = []
    const ctx = makeMockCtx({ plugin: async (mod: { name: string }, config: unknown) => void recorded.push({ name: mod.name, config }) })
    const results = await loadPlugins(ctx, {
        root: REPO,
        configs: { 'dasep-manager': { enable_hook_router: false } },
    })
    assert.equal(results.length, 36)
    assert.ok(results.every((r) => r.ok))
    assert.equal(results.filter((r) => r.entry === 'dist').length, 36)
    const mgr = recorded.find((r) => r.name === 'dasep-manager')
    assert.deepEqual(mgr!.config, { enable_hook_router: false })
})

test('loadPlugins：入口不存在 / 模块无 apply → 记 error 不中断', async () => {
    const ctx = makeMockCtx({ plugin: async () => {} })
    const manifest = [
        '- insert:',
        "    - id: good",
        "      name: './dasep-plugins/foundation/dasep-manager'",
        "    - id: missing",
        "      name: './dasep-plugins/foundation/does-not-exist'",
        '',
    ].join('\n')
    const results = await loadPlugins(ctx, { root: REPO, manifest })
    assert.equal(results.length, 2)
    assert.equal(results[0]!.ok, true)
    assert.equal(results[1]!.ok, false)
    assert.ok(results[1]!.error instanceof Error)
})

// ── 真实 cordis 端到端 ─────────────────────────────────────────────────
// 激活边界：loadPlugins 只做「解析 → import → ctx.plugin 挂载」，apply 立即执行；
// onStart（ready 事件）触发依赖宿主按 cordis Registry / DSH Loader 流程**激活插件 scope**
// （最小 `new Context()` 无激活流程，插件 scope 的 ready 监听不触发）。激活归宿主 boot。

test('端到端：真实 cordis 挂载 dasep-manager → 挂载成功、apply 已执行', async () => {
    const ctx = new Context() as unknown as DasepContext
    const manifest = [
        '- insert:',
        "    - id: dasep-manager",
        "      name: './dasep-plugins/foundation/dasep-manager'",
        '',
    ].join('\n')

    const results = await loadPlugins(ctx, { root: REPO, manifest })
    assert.equal(results.length, 1)
    assert.equal(results[0]!.ok, true)

    // apply 已执行（挂载即执行），但 onStart 未触发（最小 cordis 无激活流程，facade 在
    // onStart 才装配 → 仍 undefined；宿主激活后会装配）
    assert.equal((ctx as any).dasepFacade, undefined)

    // cordis 对同名插件重复挂载**不抛错，仅告警去重**（日志出现 duplicate plugin detected），
    // 故再次挂载仍返回 ok:true——加载器可重复调用，宿主无需防重
    const again = await loadPlugins(ctx, { root: REPO, manifest })
    assert.equal(again.length, 1)
    assert.equal(again[0]!.ok, true)
})

test('injectPluginLogger：子 ctx 注入 dasepLogger（scope=pluginId）；无 logStore 则不动', () => {
    const fakeStore: ILogSink = { write() {}, writeSync() {}, flush: async () => {} }
    const child: any = {}
    injectPluginLogger(child, fakeStore, 'dasep-manager')
    assert.ok(child.dasepLogger, '应注入 dasepLogger')
    assert.equal(child.dasepLogger.scope, 'dasep-manager')
    assert.equal(typeof child.dasepLogger.info, 'function')

    // 无 logStore（单机未装配日志 / 宿主未提供）→ 不覆盖已有值，保持 undefined 语义
    const child2: any = { dasepLogger: 'sentinel' }
    injectPluginLogger(child2, undefined, 'dasep-manager')
    assert.equal(child2.dasepLogger, 'sentinel')
    const child3: any = {}
    injectPluginLogger(child3, undefined, 'dasep-manager')
    assert.equal(child3.dasepLogger, undefined)
})

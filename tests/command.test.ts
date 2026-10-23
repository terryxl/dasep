/**
 * dasep 命令体系测试（dasep-common/src/command）。
 *
 * 守的是五条性质：
 *   1. **纯数据注册**——命令是描述 + 执行器，不感知 UI；
 *   2. **必填校验 + 去重**——坏定义不注册，重名抛错；
 *   3. **统一执行结果**——成功/失败都回 CommandResult，执行器异常不裸抛；
 *   4. **拦截语义**——intercept 命令成功执行置 intercepted:true，action 命令不拦；
 *   5. **内置命令完整**——/preference 走真实 PreferenceStore 追加偏好。
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    createCommandService,
    BUILTIN_COMMANDS,
    DASEP_GROUP,
    type CommandContext,
    type CommandDescriptor,
    type DasepContext,
} from '@dasep-ai/common'
import { createPreferenceStore } from '@dasep-ai/storage'

/** 每次独立临时目录，避免测试间互相污染 */
function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'dasep-cmd-'))
}

/** 最小执行上下文：真实 PreferenceStore 挂在 ctx.dasepPreference 上 */
function makeCtx(): CommandContext {
    const store = createPreferenceStore({ storageDir: tempDir() })
    return { ctx: { dasepPreference: store } as unknown as DasepContext }
}

const ok = (message: string): { ok: true; message: string } => ({ ok: true, message })

describe('命令注册表：注册 / 查询', () => {
    it('register 后可 get / list，list 按 name 稳定排序', () => {
        const s = createCommandService()
        s.register({ name: 'beta', pluginId: 'p', description: 'b', execute: () => ok('b') })
        s.register({ name: 'alpha', pluginId: 'p', description: 'a', execute: () => ok('a') })
        assert.equal(s.get('alpha')?.name, 'alpha')
        assert.equal(s.get('missing'), undefined)
        assert.deepEqual(s.list().map(c => c.name), ['alpha', 'beta'])
    })

    it('group 缺省为 DASEP；groups 聚合已注册组；list 可按组过滤', () => {
        const s = createCommandService()
        s.register({ name: 'x', pluginId: 'p', description: 'x', execute: () => ok('x') })
        s.register({ name: 'y', group: 'OTHER', pluginId: 'p', description: 'y', execute: () => ok('y') })
        assert.deepEqual([...s.groups()].sort(), ['DASEP', 'OTHER'])
        assert.deepEqual(s.list('DASEP').map(c => c.name), ['x'])
        assert.deepEqual(s.list('OTHER').map(c => c.name), ['y'])
    })

    it('必填校验：name / pluginId / description / execute 缺一抛错', () => {
        const s = createCommandService()
        assert.throws(() => s.register({ name: '', pluginId: 'p', description: 'd', execute: () => ok('') }))
        assert.throws(() => s.register({ name: 'x', pluginId: '', description: 'd', execute: () => ok('') }))
        assert.throws(() => s.register({ name: 'x', pluginId: 'p', description: '', execute: () => ok('') }))
        assert.throws(() => s.register({ name: 'x', pluginId: 'p', description: 'd' } as unknown as CommandDescriptor))
    })

    it('重复注册抛错', () => {
        const s = createCommandService()
        const d: CommandDescriptor = { name: 'dup', pluginId: 'p', description: 'd', execute: () => ok('') }
        s.register(d)
        assert.throws(() => s.register(d))
    })

    it('unregister 与 disposer 注销并触发变更通知', () => {
        const s = createCommandService()
        let fired = 0
        const off = s.onChange(() => { fired++ })
        const dispose = s.register({ name: 'a', pluginId: 'p', description: 'a', execute: () => ok('a') })
        assert.equal(fired, 1)
        dispose()
        assert.equal(s.get('a'), undefined)
        assert.equal(fired, 2)
        assert.equal(s.unregister('a'), false)
        off()
    })
})

describe('命令执行', () => {
    it('/preference 追加偏好到真实 store', async () => {
        const s = createCommandService()
        for (const d of BUILTIN_COMMANDS) s.register(d)
        const c = makeCtx()
        const r = await s.execute('preference', '以后用中文回答', c)
        assert.equal(r.ok, true)
        assert.match(r.message, /已添加偏好/)
        assert.deepEqual(await c.ctx.dasepPreference!.read(), ['以后用中文回答'])
    })

    it('/preference 空参数 ok:false 且不写入', async () => {
        const s = createCommandService()
        for (const d of BUILTIN_COMMANDS) s.register(d)
        const c = makeCtx()
        const r = await s.execute('preference', '   ', c)
        assert.equal(r.ok, false)
        assert.match(r.message, /用法/)
        assert.deepEqual(await c.ctx.dasepPreference!.read(), [])
    })

    it('/preference 未装配 store 时 ok:false 明确提示', async () => {
        const s = createCommandService()
        for (const d of BUILTIN_COMMANDS) s.register(d)
        const r = await s.execute('preference', 'x', { ctx: {} as unknown as DasepContext })
        assert.equal(r.ok, false)
        assert.match(r.message, /未装配/)
    })

    it('未注册命令执行抛错（调用方 bug，不吞）', async () => {
        const s = createCommandService()
        await assert.rejects(() => s.execute('nope', '', makeCtx()))
    })

    it('执行器抛异常包成 ok:false，不裸抛', async () => {
        const s = createCommandService()
        s.register({ name: 'boom', pluginId: 'p', description: 'b', execute: () => { throw new Error('爆炸') } })
        const r = await s.execute('boom', '', makeCtx())
        assert.equal(r.ok, false)
        assert.match(r.message, /爆炸/)
    })

    it('intercept 命令成功 → intercepted:true；action 命令缺省', async () => {
        const s = createCommandService()
        s.register({ name: 'int', mode: 'intercept', pluginId: 'p', description: 'i', execute: () => ok('done') })
        s.register({ name: 'act', mode: 'action', pluginId: 'p', description: 'a', execute: () => ok('done') })
        const c = makeCtx()
        assert.equal((await s.execute('int', '', c)).intercepted, true)
        assert.equal((await s.execute('act', '', c)).intercepted, undefined)
    })

    it('args 传入 trim 后的参数文本', async () => {
        const s = createCommandService()
        let got = ''
        s.register({ name: 'echo', pluginId: 'p', description: 'e', execute: (_c, args) => { got = args; return ok(args) } })
        await s.execute('echo', '  你好  世界  ', makeCtx())
        assert.equal(got, '你好  世界')
    })
})

describe('内置命令定义', () => {
    it('BUILTIN_COMMANDS 含 preference 且字段完整', () => {
        const pref = BUILTIN_COMMANDS.find(c => c.name === 'preference')
        assert.ok(pref)
        assert.equal(pref.group, DASEP_GROUP)
        assert.equal(pref.pluginId, 'dasep-preference')
        assert.equal(pref.mode, 'action')
        assert.ok(pref.description)
        assert.equal(pref.placeholder, '<文本>')
        assert.equal(typeof pref.execute, 'function')
    })

    it('内置命令无重名', () => {
        const names = BUILTIN_COMMANDS.map(c => c.name)
        assert.equal(new Set(names).size, names.length)
    })
})

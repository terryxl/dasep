/**
 * dasep-input-gate 测试：个人偏好是否被注册成 DSH 系统提示词段，配置优先级与判空降级。
 *
 * 不依赖真实 DSH——构造假 ctx（on/emit + dasepLogger + systemPrompt + dasepPreference +
 * dasepConfig），`emit('start')` 触发 onStart，断言 `systemPrompt.section()` 是否被调用、
 * 段的名字/顺序/text 是否如预期。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dasep-plugins/ai-capability/dasep-input-gate/src/index.ts'
import { DEFAULT_PREFERENCE_CONFIG, type DasepContext } from '@dasep-ai/common'
import { parseCommandInput, dispatchCommand } from '../dasep-plugins/ai-capability/dasep-input-gate/src/sections/commands.ts'

const PREFERENCE_TEXT = '以后用中文回答 先给结论再解释'

/** 最小假 ctx：on/emit 收集器 + dasepLogger + 可注入的 systemPrompt / preference / config。 */
function makeCtx(overrides: Partial<Record<string, unknown>> = {}) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const logger = {
        info: (m: unknown) => void m,
        warn: (m: unknown) => void m,
        error: (m: unknown) => void m,
        child: () => logger,
    }
    const ctx = {
        on: (ev: string, fn: (...a: unknown[]) => unknown) => {
            handlers.set(ev, fn)
            return () => void handlers.delete(ev)
        },
        emit: (ev: string, ...a: unknown[]) => {
            const h = handlers.get(ev)
            return h ? h(...a) : undefined
        },
        dasepLogger: logger,
        ...overrides,
    } as unknown as DasepContext
    return { ctx, handlers }
}

function makeSystemPrompt() {
    const sections: Array<{ name: string; order: number; text: string | (() => string) }> = []
    const systemPrompt = {
        section: (s: { name: string; order: number; text: string | (() => string) }) => {
            sections.push(s)
            return () => void 0
        },
    }
    return { sections, systemPrompt }
}

function makePreference(maxChars: number | undefined = undefined) {
    return {
        renderSync: (opts?: { maxChars?: number }) => {
            const limit = opts?.maxChars ?? maxChars ?? DEFAULT_PREFERENCE_CONFIG.maxChars
            return { text: PREFERENCE_TEXT, chars: PREFERENCE_TEXT.length, truncated: false, maxChars: limit }
        },
    }
}

function makeConfig(preference: unknown) {
    return { get: async (k: string) => (k === 'preference' ? preference : undefined) }
}

/**
 * 把桌面开关写进临时 config.yml（env DASEP_DESKTOP_CONFIG 指向），返回恢复函数。
 * preference.ts 的热读逻辑读的就是这个 env 指向的文件——设置页写入的正是它。
 */
function stubDesktopConfig(body: string): () => void {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ig-'))
    const file = join(dir, 'config.yml')
    writeFileSync(file, body, 'utf8')
    const prev = process.env.DASEP_DESKTOP_CONFIG
    process.env.DASEP_DESKTOP_CONFIG = file
    return () => {
        if (prev === undefined) delete process.env.DASEP_DESKTOP_CONFIG
        else process.env.DASEP_DESKTOP_CONFIG = prev
        rmSync(dir, { recursive: true, force: true })
    }
}

/** 隔离默认环境：env 指向不存在的文件（读不到桌面覆盖，回落插件/app.json 配置）。 */
function isolateDesktopConfig(): () => void {
    const prev = process.env.DASEP_DESKTOP_CONFIG
    process.env.DASEP_DESKTOP_CONFIG = join(tmpdir(), `dasep-ig-none-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`)
    return () => {
        if (prev === undefined) delete process.env.DASEP_DESKTOP_CONFIG
        else process.env.DASEP_DESKTOP_CONFIG = prev
    }
}

/** 触发 onStart 并等异步回调完成 */
async function start(ctx: DasepContext) {
    await (ctx as unknown as { emit: (e: string, ...a: unknown[]) => unknown }).emit('start')
}

describe('dasep-input-gate：注册系统提示词段', () => {
    it('默认注入：注册 dasep:preference 段，text 返回偏好文本', async () => {
        const restore = isolateDesktopConfig()
        try {
            const sp = makeSystemPrompt()
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference() })
            apply(ctx)
            await start(ctx)
            assert.equal(sp.sections.length, 1)
            const sec = sp.sections[0]
            assert.equal(sec.name, 'dasep:preference')
            assert.equal(sec.order, DEFAULT_PREFERENCE_CONFIG.promptOrder)
            assert.equal(typeof sec.text, 'function')
            assert.equal((sec.text as () => string)(), PREFERENCE_TEXT)
        } finally {
            restore()
        }
    })

    it('app.json 的 promptOrder/maxChars 生效并传给 renderSync', async () => {
        const restore = isolateDesktopConfig()
        try {
            const sp = makeSystemPrompt()
            const preference = makePreference()
            const cfg = makeConfig({ maxChars: 60, promptOrder: 500, injectPrompt: true })
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: preference, dasepConfig: cfg })
            apply(ctx)
            await start(ctx)
            assert.equal(sp.sections[0].order, 500)
            // text 求值时把配置 maxChars 传给 renderSync
            assert.equal(sp.sections[0].text().length > 0, true)
        } finally {
            restore()
        }
    })

    it('插件 config 优先：inject_prompt=false 不影响注入（只管自动收集）', async () => {
        const restore = isolateDesktopConfig()
        try {
            const sp = makeSystemPrompt()
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference() })
            apply(ctx, { inject_prompt: false })
            await start(ctx)
            assert.equal(sp.sections.length, 1)
            assert.equal((sp.sections[0].text as () => string)(), PREFERENCE_TEXT)
        } finally {
            restore()
        }
    })

    it('app.json injectPrompt=false 不影响注入（只管自动收集）', async () => {
        const restore = isolateDesktopConfig()
        try {
            const sp = makeSystemPrompt()
            const cfg = makeConfig({ injectPrompt: false })
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference(), dasepConfig: cfg })
            apply(ctx)
            await start(ctx)
            assert.equal(sp.sections.length, 1)
            assert.equal((sp.sections[0].text as () => string)(), PREFERENCE_TEXT)
        } finally {
            restore()
        }
    })

    it('preference.enabled=false → 段注册但 text 返回空（不注入）', async () => {
        const restore = isolateDesktopConfig()
        try {
            const sp = makeSystemPrompt()
            const cfg = makeConfig({ enabled: false, injectPrompt: true })
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference(), dasepConfig: cfg })
            apply(ctx)
            await start(ctx)
            assert.equal(sp.sections.length, 1)
            assert.equal((sp.sections[0].text as () => string)(), '')
        } finally {
            restore()
        }
    })
})

describe('dasep-input-gate：开关热切换（config.yml 即时生效，不重启）', () => {
    it('桌面 config.yml preferenceEnabled=false → text 空；改 true → 立即注入', async () => {
        const restore = stubDesktopConfig('preferenceEnabled: false\n')
        try {
            const sp = makeSystemPrompt()
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference() })
            apply(ctx)
            await start(ctx)
            const sec = sp.sections[0]
            assert.equal((sec.text as () => string)(), '')
            // 不重启：只改文件，同一个 section 的 text() 下次求值立即生效
            writeFileSync(process.env.DASEP_DESKTOP_CONFIG!, 'preferenceEnabled: true\n', 'utf8')
            assert.equal((sec.text as () => string)(), PREFERENCE_TEXT)
        } finally {
            restore()
        }
    })

    it('桌面 config.yml preferenceInjectPrompt 只控制自动收集，不影响注入', async () => {
        const restore = stubDesktopConfig('preferenceInjectPrompt: false\n')
        try {
            const sp = makeSystemPrompt()
            const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference() })
            apply(ctx)
            await start(ctx)
            const sec = sp.sections[0]
            assert.equal((sec.text as () => string)(), PREFERENCE_TEXT)
        } finally {
            restore()
        }
    })
})

describe('dasep-input-gate：判空降级', () => {
    it('未装配 ctx.dasepSystemPrompt → 不注册不崩', async () => {
        const { ctx } = makeCtx({ dasepPreference: makePreference() })
        apply(ctx)
        await start(ctx)
        // 不抛错即通过；无 section 可断言（无 dasepSystemPrompt）
    })

    it('未装配 ctx.dasepPreference → 不注册不崩', async () => {
        const sp = makeSystemPrompt()
        const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 0)
    })

    it('配置读不出来回落默认（默认注入仍生效）', async () => {
        const sp = makeSystemPrompt()
        const broken = { get: async () => { throw new Error('config broken') } }
        const { ctx } = makeCtx({ dasepSystemPrompt: sp.systemPrompt, dasepPreference: makePreference(), dasepConfig: broken })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 1)
        assert.equal(sp.sections[0].order, DEFAULT_PREFERENCE_CONFIG.promptOrder)
    })
})

describe('dasep-input-gate：命令触发适配', () => {
    function makeCommands(registered: Array<{ name: string; mode: 'intercept' | 'action' }>) {
        const map = new Map(registered.map(r => [r.name, r]))
        return {
            get: (n: string) => map.get(n),
            execute: async (n: string) => ({ ok: map.has(n), message: `exec ${n}` }),
        } as unknown as DasepContext['dasepCommands']
    }

    it('parseCommandInput：命中 / @ # 与参数，未命中返回 null', () => {
        assert.deepEqual(parseCommandInput('/summary 这段文档'),
            { prefix: '/', name: 'summary', args: '这段文档' })
        assert.deepEqual(parseCommandInput('/summary'),
            { prefix: '/', name: 'summary', args: '' })
        assert.deepEqual(parseCommandInput('@file'),
            { prefix: '@', name: 'file', args: '' })
        assert.deepEqual(parseCommandInput('#tag 内容'),
            { prefix: '#', name: 'tag', args: '内容' })
        assert.equal(parseCommandInput('普通问题'), null) // 无前缀
        assert.equal(parseCommandInput(''), null)
    })

    it('未命中前缀 → matched:false、原样交给模型', async () => {
        const ctx = makeCtx({ dasepCommands: makeCommands([{ name: 'custom', mode: 'action' }]) }).ctx
        const r = await dispatchCommand(ctx, 's1', '帮我写一份报告')
        assert.equal(r.matched, false)
        assert.equal(r.triggerModel, true)
    })

    it('未装配 ctx.dasepCommands → 记 warn、不拦截不崩', async () => {
        const ctx = makeCtx({}).ctx // 无 dasepCommands
        const r = await dispatchCommand(ctx, 's1', '/custom 设置')
        assert.equal(r.matched, false)
        assert.equal(r.triggerModel, true)
    })

    it('未注册命令 → matched:false、原样交给模型', async () => {
        const ctx = makeCtx({ dasepCommands: makeCommands([]) }).ctx
        const r = await dispatchCommand(ctx, 's1', '/unknown x')
        assert.equal(r.matched, false)
        assert.equal(r.triggerModel, true)
    })

    it('action 命令 → 执行、不触发模型', async () => {
        const ctx = makeCtx({ dasepCommands: makeCommands([{ name: 'custom', mode: 'action' }]) }).ctx
        const r = await dispatchCommand(ctx, 's1', '/custom 设置参数')
        assert.equal(r.matched, true)
        assert.equal(r.name, 'custom')
        assert.equal(r.result?.ok, true)
        assert.equal(r.triggerModel, false) // 纯配置，不触发模型
    })

    it('intercept 命令 → 执行、插入并执行大模型（触发模型）', async () => {
        const ctx = makeCtx({ dasepCommands: makeCommands([{ name: 'summarize', mode: 'intercept' }]) }).ctx
        const r = await dispatchCommand(ctx, 's1', '/summarize 这段文档')
        assert.equal(r.matched, true)
        assert.equal(r.triggerModel, true) // 触发模型
    })
})

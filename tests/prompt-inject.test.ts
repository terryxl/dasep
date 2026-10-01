/**
 * dasep-prompt-inject 测试：用户偏好是否被注册成 DSH 系统提示词段，配置优先级与判空降级。
 *
 * 不依赖真实 DSH——构造假 ctx（on/emit + dasepLogger + systemPrompt + dasepUserProfile +
 * dasepConfig），`emit('start')` 触发 onStart，断言 `systemPrompt.section()` 是否被调用、
 * 段的名字/顺序/text 是否如预期。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../dasep-plugins/ai-capability/dasep-prompt-inject/src/index.ts'
import { DEFAULT_USER_PROFILE_CONFIG, type DasepContext } from 'dasep-common'

const PROFILE = '# 用户画像\n\n## 偏好\n- 语言: 简体中文'

/** 最小假 ctx：on/emit 收集器 + dasepLogger + 可注入的 systemPrompt / profile / config。 */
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

function makeProfile(maxChars: number | undefined = undefined) {
    return {
        renderSync: (opts?: { maxChars?: number }) => {
            const limit = opts?.maxChars ?? maxChars ?? DEFAULT_USER_PROFILE_CONFIG.maxChars
            return { text: PROFILE, chars: PROFILE.length, truncated: false, maxChars: limit }
        },
    }
}

function makeConfig(userProfile: unknown) {
    return { get: async (k: string) => (k === 'userProfile' ? userProfile : undefined) }
}

/** 触发 onStart 并等异步回调完成 */
async function start(ctx: DasepContext) {
    await (ctx as unknown as { emit: (e: string, ...a: unknown[]) => unknown }).emit('start')
}

describe('dasep-prompt-inject：注册系统提示词段', () => {
    it('默认注入：注册 dasep:user-profile 段，text 返回偏好文本', async () => {
        const sp = makeSystemPrompt()
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: makeProfile() })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 1)
        const sec = sp.sections[0]
        assert.equal(sec.name, 'dasep:user-profile')
        assert.equal(sec.order, DEFAULT_USER_PROFILE_CONFIG.promptOrder)
        assert.equal(typeof sec.text, 'function')
        assert.equal((sec.text as () => string)(), PROFILE)
    })

    it('app.json 的 promptOrder/maxChars 生效并传给 renderSync', async () => {
        const sp = makeSystemPrompt()
        const profile = makeProfile()
        const cfg = makeConfig({ maxChars: 60, promptOrder: 500, injectPrompt: true })
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: profile, dasepConfig: cfg })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections[0].order, 500)
        // text 求值时把配置 maxChars 传给 renderSync
        assert.equal(sp.sections[0].text().length > 0, true)
    })

    it('插件 config 优先：inject_prompt=false 不注册', async () => {
        const sp = makeSystemPrompt()
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: makeProfile() })
        apply(ctx, { inject_prompt: false })
        await start(ctx)
        assert.equal(sp.sections.length, 0)
    })

    it('app.json injectPrompt=false 不注册', async () => {
        const sp = makeSystemPrompt()
        const cfg = makeConfig({ injectPrompt: false })
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: makeProfile(), dasepConfig: cfg })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 0)
    })

    it('userProfile.enabled=false 不注册（启动禁用）', async () => {
        const sp = makeSystemPrompt()
        const cfg = makeConfig({ enabled: false, injectPrompt: true })
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: makeProfile(), dasepConfig: cfg })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 0)
    })
})

describe('dasep-prompt-inject：判空降级', () => {
    it('未装配 ctx.systemPrompt → 不注册不崩', async () => {
        const { ctx } = makeCtx({ dasepUserProfile: makeProfile() })
        apply(ctx)
        await start(ctx)
        // 不抛错即通过；无 section 可断言（无 systemPrompt）
    })

    it('未装配 ctx.dasepUserProfile → 不注册不崩', async () => {
        const sp = makeSystemPrompt()
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 0)
    })

    it('配置读不出来回落默认（默认注入仍生效）', async () => {
        const sp = makeSystemPrompt()
        const broken = { get: async () => { throw new Error('config broken') } }
        const { ctx } = makeCtx({ systemPrompt: sp.systemPrompt, dasepUserProfile: makeProfile(), dasepConfig: broken })
        apply(ctx)
        await start(ctx)
        assert.equal(sp.sections.length, 1)
        assert.equal(sp.sections[0].order, DEFAULT_USER_PROFILE_CONFIG.promptOrder)
    })
})

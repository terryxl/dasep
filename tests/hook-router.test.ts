import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DASE_EVENTS, type DasepContext } from '@dasep-ai/common'
import { createHookRouter, translateNative } from '../dasep-plugins/foundation/dasep-manager/src/service/hook-router.ts'

/** 构造一个 mitt 式的假 ctx：on/emit 共用同一 emitter，模拟真实 cordis 上下文。 */
function makeCtx(overrides: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<Function>>()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: (event: string, handler: (...args: any[]) => any) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(handler)
      return () => listeners.get(event)!.delete(handler)
    },
    emit: (event: string, ...args: unknown[]) => {
      listeners.get(event)?.forEach((h) => h(...args))
    },
    ...overrides,
  } as unknown as DasepContext
  return { ctx, listeners }
}

test('translateNative：agent/pre-step → before_prompt（含 messages/turn/step）', () => {
  const t = translateNative(DASE_EVENTS.AGENT_PRE_STEP, {
    messages: [{ role: 'user', content: 'hi' }],
    turn: 1,
    step: 0,
    sessionId: 's-1',
  })
  assert.ok(t)
  assert.equal(t.hook, 'before_prompt')
  assert.equal(t.payload.type, 'before_prompt')
  assert.equal(t.payload.sessionId, 's-1')
  assert.equal(t.payload.turn, 1)
  assert.equal(t.payload.step, 0)
})

test('translateNative：tools/pre-execute 无 kind → before_invoke_skill（name 取工具名）', () => {
  const t = translateNative(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'web-search', arguments: { q: 'x' } })
  assert.ok(t)
  assert.equal(t.hook, 'before_invoke_skill')
  assert.equal(t.payload.name, 'web-search')
  assert.deepEqual(t.payload.arguments, { q: 'x' })
  assert.equal(t.payload.kind, undefined)
})

test('translateNative：tools/pre-execute kind=connector → before_invoke_connector', () => {
  const t = translateNative(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'crm', kind: 'connector' })
  assert.ok(t)
  assert.equal(t.hook, 'before_invoke_connector')
  assert.equal(t.payload.name, 'crm')
})

test('translateNative：tools/result kind=connector → after_invoke_connector（含 result）', () => {
  const t = translateNative(DASE_EVENTS.TOOLS_RESULT, { name: 'crm', kind: 'connector', result: { ok: true } })
  assert.ok(t)
  assert.equal(t.hook, 'after_invoke_connector')
  assert.equal(t.payload.result && (t.payload.result as any).ok, true)
})

test('translateNative：agent/error → on_error（含 error/turn/step）', () => {
  const t = translateNative(DASE_EVENTS.AGENT_ERROR, { error: new Error('boom'), turn: 1, step: 2 })
  assert.ok(t)
  assert.equal(t.hook, 'on_error')
  assert.equal(t.payload.type, 'on_error')
  assert.ok(t.payload.error instanceof Error)
})

test('translateNative：agent/request-error → on_error（含 provider/failure）', () => {
  const t = translateNative(DASE_EVENTS.AGENT_REQUEST_ERROR, { provider: 'openai', failure: { code: 429 } })
  assert.ok(t)
  assert.equal(t.hook, 'on_error')
  assert.equal(t.payload.provider, 'openai')
})

test('translateNative：turn/end → after_prompt', () => {
  const t = translateNative(DASE_EVENTS.TURN_END, { turn: 2 })
  assert.ok(t)
  assert.equal(t.hook, 'after_prompt')
  assert.equal(t.payload.turn, 2)
})

test('translateNative：框架事件（saas-online / dsh / start）不在翻译表内 → null', () => {
  assert.equal(translateNative(DASE_EVENTS.SAAS_ONLINE, {}), null)
  assert.equal(translateNative(DASE_EVENTS.DSH_RAW, {}), null)
  assert.equal(translateNative('unknown/event', {}), null)
})

test('route：扇出到订阅者（ctx.on 与 ctx.emit 同一 emitter 命中）', () => {
  const { ctx } = makeCtx()
  const router = createHookRouter(ctx)
  const seen: unknown[] = []
  ctx.on('before_prompt', (p: unknown) => seen.push(p))

  router.route(DASE_EVENTS.AGENT_PRE_STEP, { messages: ['m'], turn: 1, step: 0 })

  assert.equal(seen.length, 1)
  const p = seen[0] as Record<string, unknown>
  assert.equal(p.type, 'before_prompt')
  assert.equal(p.turn, 1)
})

test('mount：订阅 DSH 原生事件源，DSH 发事件即扇出 dasep 钩子', () => {
  const { ctx } = makeCtx()
  const router = createHookRouter(ctx)
  const seen: unknown[] = []
  ctx.on('before_invoke_skill', (p: unknown) => seen.push(p))

  const dispose = router.mount()
  // 模拟 DSH 内核发 tools/pre-execute
  ctx.emit(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'web-search' })

  assert.equal(seen.length, 1)
  assert.equal((seen[0] as Record<string, unknown>).name, 'web-search')

  // 卸载后不再扇出（C-6 / R1）
  dispose()
  ctx.emit(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'web-search' })
  assert.equal(seen.length, 1)
})

test('mount：enable_hook_router=false 时不接线（manager 侧由 apply 判定）', () => {
  // 这里只验证 createHookRouter 本身不强制 mount；实际开关在 apply 里由 config 控制
  const { ctx } = makeCtx()
  const router = createHookRouter(ctx)
  assert.equal(typeof router.mount, 'function')
  assert.equal(typeof router.route, 'function')
})

test('端到端：skill-guard 语义（单机放行 / SaaS fail-closed）在扇出后被触发', () => {
  // 复刻 skill-guard 的订阅形态：ctx.on('before_invoke_skill', guard)
  const { ctx } = makeCtx({ dasepRbac: undefined })
  const router = createHookRouter(ctx)
  router.mount()

  // 单机：rbac 未装配 → 放行
  const guardSkillSingle = (p: Record<string, unknown>) => {
    if (!ctx.dasepRbac) return // 单机放行
  }
  ctx.on('before_invoke_skill', guardSkillSingle)
  assert.doesNotThrow(() => ctx.emit(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'web-search' }))

  // SaaS：rbac 已装配但 canUse false → 拦截（fail-closed）
  const rbac = {
    ready: () => true,
    canUse: () => false,
    refresh: async () => {},
  }
  const ctx2 = makeCtx({ dasepRbac: rbac }).ctx
  const router2 = createHookRouter(ctx2)
  router2.mount()
  const guardSkillCloud = (p: Record<string, unknown>) => {
    const name = typeof p.name === 'string' ? p.name : ''
    if (!ctx2.dasepRbac) return
    if (!ctx2.dasepRbac.ready()) throw new Error('not ready')
    if (!ctx2.dasepRbac.canUse('skill', name)) throw new Error(`no auth ${name}`)
  }
  ctx2.on('before_invoke_skill', guardSkillCloud)
  assert.throws(
    () => ctx2.emit(DASE_EVENTS.TOOLS_PRE_EXECUTE, { name: 'web-search' }),
    /no auth web-search/,
  )
})

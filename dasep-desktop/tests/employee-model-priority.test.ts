/**
 * 2026-11-13 用户定版口径的回归测试：
 *   「数字员工设置的模型 = 该员工**所有操作**的默认模型（管家不例外）；
 *     只有没设置时，才使用「设置 · 模型与智能」里的主模型。」
 *
 * 覆盖三处真源：
 *   - backend/dist/domain/employee-model.js —— 生效模型解析（员工 > 主模型 > env 快照）
 *   - backend/dist/employee-memory-distill.js —— 后台 LLM 句柄包装（自动带 provider/model）
 *   - ../tools/office/llm.ts —— office 桥默认模型动态读取（不是启动快照）
 *
 * 这些注册表挂在 globalThis 上（跨源码/产物模块实例共享），每个用例结束必须复位。
 * 跑法：`node --test dasep-desktop/tests/employee-model-priority.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  registerGlobalDefaultModelResolver,
  resolveEffectiveModel,
  resolveGlobalDefaultModel,
} from '../../dasep-modules/dasep-employee/backend/dist/domain/employee-model.js'
import {
  registerDistillLlm,
  getDistillLlm,
  distillLlmForEmployee,
} from '../../dasep-modules/dasep-employee/backend/dist/employee-memory-distill.js'

function reset(): void {
  registerGlobalDefaultModelResolver(null)
  registerDistillLlm(null)
  delete process.env.DASEP_OFFICE_LLM_PROVIDER
  delete process.env.DASEP_OFFICE_LLM_MODEL
}

test('员工显式模型优先；未设置 / 脏值回落主模型', () => {
  reset()
  registerGlobalDefaultModelResolver(() => ({ provider: 'main-p', model: 'main-m' }))
  assert.deepEqual(resolveEffectiveModel('doubao:0'), {
    provider: 'doubao', model: '0', source: 'employee',
  })
  assert.equal(resolveEffectiveModel('')?.source, 'global')
  assert.equal(resolveEffectiveModel('')?.provider, 'main-p')
  assert.equal(resolveEffectiveModel('no-colon')?.provider, 'main-p')
  reset()
})

test('主模型是动态的：设置页换值后无需重启即生效', () => {
  reset()
  registerGlobalDefaultModelResolver(() => ({ provider: 'old-p', model: 'old-m' }))
  assert.equal(resolveEffectiveModel('')?.provider, 'old-p')
  registerGlobalDefaultModelResolver(() => ({ provider: 'new-p', model: 'new-m' }))
  assert.equal(resolveEffectiveModel('')?.provider, 'new-p')
  reset()
})

test('解析器失效回落 env 快照；全都没有则 null（不强行装配）', () => {
  reset()
  process.env.DASEP_OFFICE_LLM_PROVIDER = 'env-p'
  process.env.DASEP_OFFICE_LLM_MODEL = 'env-m'
  registerGlobalDefaultModelResolver(() => null)
  assert.equal(resolveEffectiveModel('')?.source, 'env')
  assert.equal(resolveEffectiveModel('')?.provider, 'env-p')
  delete process.env.DASEP_OFFICE_LLM_PROVIDER
  delete process.env.DASEP_OFFICE_LLM_MODEL
  assert.equal(resolveGlobalDefaultModel(), null)
  reset()
})

test('后台 LLM 包装器按员工模型发调用；显式模型不被覆盖', async () => {
  reset()
  let captured: { provider?: string; model?: string } | null = null
  registerDistillLlm(async (opts) => { captured = opts; return 'ok' })
  registerGlobalDefaultModelResolver(() => ({ provider: 'main-p', model: 'main-m' }))

  const employeeLlm = distillLlmForEmployee('doubao:0')
  assert.equal(typeof employeeLlm, 'function')
  assert.equal(getDistillLlm() !== null, true)
  await employeeLlm!({ system: 's', prompt: 'p' })
  assert.equal(captured?.provider, 'doubao')
  assert.equal(captured?.model, '0')

  // Router 等调用方显式指定的专用模型优先级更高。
  await employeeLlm!({ system: 's', prompt: 'p', provider: 'router-p', model: 'router-m' })
  assert.equal(captured?.provider, 'router-p')

  // 员工没设置 → 主模型。
  const defaultLlm = distillLlmForEmployee('')
  await defaultLlm!({ system: 's', prompt: 'p' })
  assert.equal(captured?.provider, 'main-p')
  assert.equal(captured?.model, 'main-m')

  // LLM 未注入时包装器返回 null，不让模型口径把功能弄挂。
  registerDistillLlm(null)
  assert.equal(distillLlmForEmployee('doubao:0'), null)
  reset()
})

test('office 桥默认模型每次调用动态解析，显式参数仍优先', async () => {
  const { configureLlm, generateText } = await import('../tools/office/llm.ts')
  const calls: { provider: string; model: string }[] = []
  let current = { provider: 'dyn-1', model: 'm-1' }
  configureLlm({
    call: {
      stream: async function* (o) {
        calls.push({ provider: o.provider, model: o.model })
        yield { type: 'text-delta', text: 'hi' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    defaultProvider: 'static-p',
    defaultModel: 'static-m',
    defaultModelRef: () => current,
  })
  assert.equal(await generateText({ system: 's', prompt: 'p' }), 'hi')
  assert.deepEqual(calls[0], { provider: 'dyn-1', model: 'm-1' })

  current = { provider: 'dyn-2', model: 'm-2' }
  await generateText({ system: 's', prompt: 'p' })
  assert.equal(calls[1].provider, 'dyn-2')

  await generateText({ system: 's', prompt: 'p', provider: 'emp-p', model: 'emp-m' })
  assert.deepEqual(calls[2], { provider: 'emp-p', model: 'emp-m' })
})

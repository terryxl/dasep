/**
 * chain-entries —— 「调用链」事件转换的口径锁定（纯函数，零 runtime import）。
 *
 * 重点锁住 2026-10-16 新增的「请求底座」可见化：
 *  - `system/message` / `request/header` 必须能被转成 `kind: "request"` 条目（旧实现落进
 *    default 分支被静默丢弃 → 用户根本看不到那 24 份工具定义，也就无法解释「一轮为什么几万 token」）；
 *  - `request/header` 的工具清单必须按体积降序、token 为字符数估算（≈3.6 字符/token）；
 *  - `user/message` 必须按 `source.kind` 分流：只有 `user` 是「提问」，其余是「上下文注入」
 *    （runtime-context 快照曾被误标成提问，还会把调用链切出一堆空的「第 N 轮问答」）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  toChainEntry,
  toChainWithContext,
  type ChainToolInfo,
  type CtxItem,
} from '../dasep-component/src/chat-view/components/chat/chain/chainEntries.ts'

/** 造一条 wire 事件 record。 */
function ev(type: string, seq: number, data: Record<string, unknown>) {
  return { type, seq, time: 1_700_000_000_000 + seq, data } as never
}

function toolDef(name: string, filler: number) {
  return { name, description: 'x'.repeat(filler), parameters: { type: 'object' } }
}

test('system/message → 请求底座（系统提示），detail 为全文', () => {
  const e = toChainEntry(ev('system/message', 13, { message: { content: [{ type: 'text', text: 'a'.repeat(360) }] } }))
  assert.ok(e)
  assert.equal(e.kind, 'request')
  assert.equal(e.type, 'system/message')
  assert.match(e.title, /请求底座 · 系统提示 · 360 字 ≈ 0\.10k tok/)
  assert.equal(e.detail.length, 360)
})

test('request/header → 请求底座（工具清单），按体积降序且带估算 token', () => {
  const e = toChainEntry(
    ev('request/header', 16, {
      reason: 'initial',
      header: {
        config: { provider: 'p', model: 'm' },
        tools: [toolDef('small', 100), toolDef('big', 1000)],
      },
    }),
  )
  assert.ok(e)
  assert.equal(e.kind, 'request')
  assert.equal(e.tools?.length, 2)
  assert.deepEqual(
    e.tools?.map((t: ChainToolInfo) => t.name),
    ['big', 'small'],
  )
  const big = e.tools?.[0]
  assert.ok(big)
  assert.equal(big.tokens, Math.round(big.chars / 3.6))
  assert.match(e.title, /请求底座 · 工具 2 个 · 定义 ≈/)
  assert.match(e.detail, /provider \/ model：p \/ m/)
  // 必须交代「不落新事件 ≠ 不再重发」，否则会被读成「只有第一轮带工具」。
  assert.match(e.detail, /沿用/)
})

test('user/message（source.kind=user）→ 提问', () => {
  const e = toChainEntry(ev('user/message', 14, { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }))
  assert.ok(e)
  assert.equal(e.kind, 'prompt')
  assert.equal(e.title, '你好')
})

test('user/message（source.kind=runtime-context）→ 上下文注入，不是提问', () => {
  const e = toChainEntry(
    ev('user/message', 15, {
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'dasep:runtime-context', text: '...' }] },
      content: [{ type: 'text', text: 'snapshot'.repeat(10) }],
    }),
  )
  assert.ok(e)
  assert.equal(e.kind, 'inject')
  assert.match(e.title, /注入上下文 · dasep:runtime-context · 80 字/)
})

test('不关心的事件返回 null', () => {
  assert.equal(toChainEntry(ev('turn/start', 10, { turn: 1 })), null)
  assert.equal(toChainEntry(ev('request/context', 17, { provider: 'p', model: 'm' })), null)
})

test('toChainWithContext：上下文按序累积，工具定义只进一行摘要', () => {
  const ctx: CtxItem[] = []
  const ctxOf = () => ctx.map((c) => c.role).join(' → ')

  toChainWithContext(ev('system/message', 13, { message: { content: [{ type: 'text', text: 'sys' }] } }), ctx)
  toChainWithContext(ev('user/message', 14, { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }), ctx)
  toChainWithContext(
    ev('user/message', 15, {
      source: { kind: 'runtime-context', sections: [{ name: 'dasep:runtime-context', text: 'x' }] },
      content: [{ type: 'text', text: 'ctx' }],
    }),
    ctx,
  )
  toChainWithContext(
    ev('request/header', 16, {
      reason: 'initial',
      header: { config: { provider: 'p', model: 'm' }, tools: [toolDef('read', 438)] },
    }),
    ctx,
  )
  assert.equal(ctxOf(), '系统 → 用户 → 上下文 → 工具定义')

  const reply = toChainWithContext(
    ev('assistant/message', 20, { message: { content: [{ type: 'text', text: '答' }] } }),
    ctx,
  )
  assert.ok(reply?.prompt)
  // 提示词里应包含前四段，且工具定义是摘要而非全量 schema。
  for (const role of ['系统', '用户', '上下文', '工具定义']) {
    assert.match(reply.prompt, new RegExp(`【${role}】`))
  }
  assert.match(reply.prompt, /共 1 个 · \d+ 字符 ≈ \d+ tok（明细见/)
  assert.ok(!reply.prompt.includes('"parameters"'))
  assert.equal(ctxOf(), '系统 → 用户 → 上下文 → 工具定义 → 模型')
})

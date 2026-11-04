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
  buildChainFromRecords,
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
  // 2026-11-04：turn/start 与 request/context 已纳入「全都加上」的映射（见下方新用例），
  // 这里改用真正未知的事件类型验证 default 分支。
  assert.equal(toChainEntry(ev('future/unknown-event', 10, { foo: 1 })), null)
  assert.equal(toChainEntry(ev('session/heartbeat', 17, { at: 1 })), null)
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

test('toChainWithContext：消息删除（surfaceOp=replace）把被遮蔽条目移出重构，载体本身跳过', () => {
  const ctx: CtxItem[] = []
  const ctxOf = () => ctx.map((c) => c.role).join(' → ')

  toChainWithContext(ev('system/message', 9, { message: { content: [{ type: 'text', text: 'sys' }] } }), ctx)
  toChainWithContext(ev('user/message', 10, { source: { kind: 'user' }, content: [{ type: 'text', text: '被删的问题' }] }), ctx)
  toChainWithContext(ev('assistant/message', 20, { message: { content: [{ type: 'text', text: '被删的回答' }] } }), ctx)
  assert.equal(ctxOf(), '系统 → 用户 → 模型')

  // 删除载体：零宽空格 user/message（source.kind='dasep-message-delete'）——不进条目、不进重构。
  const carrier = toChainWithContext(
    ev('user/message', 70, {
      source: { kind: 'dasep-message-delete' },
      content: [{ type: 'text', text: '\u200b' }],
    }) as never & { surfaceOp: unknown; sourceEventSeqs: unknown },
    ctx,
  )
  assert.equal(carrier, null)

  // wire 上 surfaceOp / sourceEventSeqs 在 record 顶层（不在 data 里）。
  const replaceRec = {
    ...ev('user/message', 70, { source: { kind: 'dasep-message-delete' }, content: [{ type: 'text', text: '\u200b' }] }),
    sourceEventSeqs: [10, 20],
    surfaceOp: { op: 'replace', startSeq: 10, endSeq: 20 },
  } as never
  assert.equal(toChainWithContext(replaceRec, ctx), null)
  // 被遮蔽的 user + assistant 都移出了，只剩系统提示 —— 与 deriveMessages() 口径一致。
  assert.equal(ctxOf(), '系统')

  // 之后的正常请求上下文里不应再出现被删内容。
  const reply = toChainWithContext(
    ev('assistant/message', 82, { message: { content: [{ type: 'text', text: '新回答' }] } }),
    ctx,
  )
  assert.ok(reply?.prompt)
  assert.ok(!reply.prompt.includes('被删的问题'))
  assert.ok(!reply.prompt.includes('被删的回答'))
  assert.match(reply.prompt, /【系统】/)
})

test('全量事件映射（2026-11-04）：7 类之外的 DSH 事件也进链路，且不污染 token 汇总', () => {
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['request/context', { provider: 'p', model: 'm', contextWindow: 262144 }, 'request', '请求底座 · 上下文窗口'],
    ['permission/preset', { preset: 'workspace-write' }, 'request', '会话配置 · 权限档'],
    ['sandbox/mode', { mode: 'workspace-write' }, 'request', '会话配置 · 沙箱模式'],
    ['approval/policy', { policy: 'ask' }, 'request', '会话配置 · 审批策略'],
    ['command/run', { commandId: 'c1', name: 'permission', args: ' workspace-write' }, 'tool', '命令 · /permission'],
    ['command/done', { commandId: 'c1', kind: 'success', text: 'ok' }, 'toolResult', '命令结果'],
    ['turn/start', { turn: 1 }, 'attempt', '回合开始'],
    ['step/end', { turn: 1, step: 2 }, 'attempt', '步骤结束'],
    ['developer/message', { message: { content: [{ type: 'tool-addition', toolName: 'edit' }] } }, 'request', '工具注册变更'],
    ['session/title', { title: '标题', source: { kind: 'fallback' } }, 'request', '会话标题'],
    ['session/title-llm-request', { route: { provider: 'p', model: 'm' }, system: 'sys' }, 'request', '会话标题 · 模型请求'],
  ]
  for (const [type, data, kind, titlePart] of cases) {
    const e = toChainEntry(ev(type, 100, data))
    assert.ok(e, `${type} 应产出条目`)
    assert.equal(e.kind, kind, `${type} kind`)
    assert.ok(e.title.includes(titlePart), `${type} 标题应含「${titlePart}」，实际 ${e.title}`)
    assert.equal(e.inputTokens, undefined, `${type} 不得计入轮次 token 汇总`)
  }
  // model/selection（2026-11-04 用户反馈）：「模型选择」条目全是噪音，整类事件不再进链路。
  assert.equal(toChainEntry(ev('model/selection', 100, { provider: 'p', model: 'm' })), null)
  // agent/inbox/spliced（2026-11-04）：inbox 排队簿记不进模型上下文，不再产出条目——
  // 真正进上下文的载体是 claim 后的 user/message（提问），自带切轮；此前映射成 inject
  // 会让一条追加消息凭空多切两轮（用户实报「链路怎么出现了三条」）。
  assert.equal(toChainEntry(ev('agent/inbox/spliced', 100, { target: 'next-step', inserted: [{ content: [{ type: 'text', text: '追加' }] }] })), null)
  assert.equal(toChainEntry(ev('agent/inbox/spliced', 100, { target: 'next-step', removedCount: 1, inserted: [] })), null)
  // session/end-seed（2026-11-04 用户反馈「很多条会话种子事件结束」）：基础设施噪音，整类不进链路。
  assert.equal(toChainEntry(ev('session/end-seed', 101, {})), null)
  // command/run（2026-11-04 用户反馈「命令条目太空」）：补参数、触发来源、命令说明；callId 承担配对。
  const run = toChainEntry(ev('command/run', 102, { commandId: 'c1', name: 'permission', args: ' workspace-write', source: { kind: 'user' } }))
  assert.ok(run)
  assert.equal(run.callId, 'c1', 'command/run 的 callId 应为 commandId（与 done 配对）')
  assert.match(run.detail, /命令：\/permission workspace-write/)
  assert.match(run.detail, /触发来源：用户输入/)
  assert.match(run.detail, /说明：切换会话权限档/)
  // command/done：结果类别中文化 + commandResult 供 ChainLog 配对渲染。
  const done = toChainEntry(ev('command/done', 103, { commandId: 'c1', kind: 'success', text: 'ok' }))
  assert.ok(done)
  assert.ok(done.title.includes('命令结果 · 成功'), `实际 ${done.title}`)
  assert.equal(done.callId, 'c1')
  assert.deepEqual(done.commandResult, { kind: 'success', text: 'ok' })
})

test('buildChainFromRecords：系统提示 replace 保留历史、删除载体区间真正剔除', () => {
  const wrap = (type: string, seq: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ type: 'event', event: { ...ev(type, seq, data), ...extra } }) as never
  const records = [
    wrap('system/message', 7, { message: { content: [{ type: 'text', text: '旧系统提示' }] } }),
    wrap('user/message', 10, { source: { kind: 'user' }, content: [{ type: 'text', text: '被删的提问' }] }),
    wrap('assistant/message', 11, { message: { content: [{ type: 'text', text: '被删的回复' }] } }),
    // DSH 每轮用 replace 重发系统提示：它本身要显示，且不应把上一轮的旧提示条目删掉。
    wrap('system/message', 21, { message: { content: [{ type: 'text', text: '新系统提示' }] } },
      { surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 }, sourceEventSeqs: [7] }),
    // 用户主动删除：载体不显示，[10,11] 区间内的历史条目从链路移除。
    wrap('user/message', 70, { source: { kind: 'dasep-message-delete' }, content: [{ type: 'text', text: '\u200b' }] },
      { surfaceOp: { op: 'replace', startSeq: 10, endSeq: 11 }, sourceEventSeqs: [10, 11] }),
  ]
  const entries = buildChainFromRecords(records)
  const titles = entries.map((e) => e.title).join(' | ')
  assert.equal(entries.filter((e) => e.type === 'system/message').length, 2, '两轮系统提示都要在链路里')
  assert.match(titles, /旧系统提示|请求底座 · 系统提示/)
  assert.ok(!titles.includes('被删的提问'), '删除区间内的提问不显示')
  assert.ok(!titles.includes('被删的回复'), '删除区间内的回复不显示')
  assert.ok(!titles.includes('dasep-message-delete'), '删除载体本身不显示')
})

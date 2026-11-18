/**
 * chatProjection 投影层测试（P0-A）。
 *
 * 跑法：node --test tests/chat-projection.test.ts
 *
 * 用 node:test + node:assert，零测试依赖（Node ≥ 22 原生剥离类型）。
 * 投影模块本身零 runtime import，无需先 build 任何 workspace 包。
 *
 * 覆盖重点：
 *   1. 轮次归属：turn/start…turn/end 包夹，节点 turn/step 字段来自事件而非猜测
 *   2. 工具配对：tool/call + tool/result（done / error / 孤儿结果 / 中断收敛）
 *   3. 消息过滤：注入上下文不投影；正文思考皆空的 assistant 步骤不投影
 *   4. surfaceOp=replace 区间过滤（compact 折叠）
 *   5. 边界轮：空轮不发射；进行中轮零节点也发射；窗口截断 pre 桶；前轮未闭合（崩溃）合成 interrupted
 *   6. 对象复用签名：同输入引用稳定；追加事件只重建受影响轮；gap 插队（段长变化）使复用失效
 *   7. usage / interrupted 标记提取
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { projectChat, isIntermediateReplySeq, type ProjectionEvent, type TurnProjection } from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

/* ── 事件构造助手（wire record 形状） ── */

let SEQ = 0

/** 造一条事件：seq 自增（显式传 seq 覆盖），data 为事件体。 */
function ev(type: string, data: Record<string, unknown>, opts?: {
  seq?: number
  time?: number
  ignorable?: boolean
  surfaceOp?: unknown
}): ProjectionEvent {
  const seq = opts?.seq ?? ++SEQ
  return {
    type,
    seq,
    time: opts?.time ?? 1000 + seq,
    data,
    ...(opts?.ignorable === true ? { ignorable: true } : {}),
    ...(opts?.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}),
  }
}

const turnStart = (turn: number, seq?: number) => ev('turn/start', { turn }, seq === undefined ? undefined : { seq })
const turnEnd = (turn: number, reason: Record<string, unknown>, seq?: number) =>
  ev('turn/end', { turn, reason }, seq === undefined ? undefined : { seq })
const userMsg = (text: string, seq?: number, source: Record<string, unknown> = { kind: 'user' }) =>
  ev('user/message', { id: `msg-u-${seq ?? 0}`, role: 'user', content: [{ type: 'text', text }], source })
const assistantMsg = (blocks: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  ev('assistant/message', { turn: 1, step: 1, message: { id: 'msg-a', role: 'assistant', content: blocks, source: { provider: 'p', model: 'm' } }, ...extra })
const toolCall = (callId: string, name: string, args: Record<string, unknown>, turn = 1, step = 1) =>
  ev('tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
const toolResult = (callId: string, text: string, isError = false, extra: Record<string, unknown> = {}) =>
  ev('tool/result', { turn: 1, step: 1, message: { id: 'msg-t', role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId }, isError }, ...extra })

/** 轮内取节点（按 kind 过滤）。 */
function nodesOf(t: TurnProjection | undefined, kind: string): Array<Record<string, unknown>> {
  return (t?.nodes ?? []).filter((n) => n.kind === kind) as Array<Record<string, unknown>>
}

describe('基础轮次归属', () => {
  it('user → assistant(正文+思考) → completed：节点、状态、runningIndex', () => {
    const events = [
      turnStart(1),
      userMsg('你好'),
      assistantMsg([{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '你好！' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1)
    const t = p.turns[0]
    assert.equal(t.key, 't:1')
    assert.equal(t.status, 'completed')
    assert.equal(p.runningIndex, null)
    assert.equal(t.nodes.length, 2)
    assert.equal(nodesOf(t, 'user').length, 1)
    const a = nodesOf(t, 'assistant-step')[0]
    assert.equal(a.text, '你好！')
    assert.equal(a.reasoning, '想一想')
    assert.equal(a.hasToolCalls, false)
    assert.equal(a.interrupted, false)
    // turn/end 记入 endSeq/endAt
    assert.equal(t.endSeq, events[3].seq)
    assert.equal(t.startSeq, events[0].seq)
  })

  it('注入上下文（source.kind!=="user"）不投影；整轮无可见节点不发射', () => {
    const events = [
      turnStart(1),
      userMsg('注入', undefined, { kind: 'file-change' }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 0)
  })

  it('纯 tool-call 块的 assistant/message 不投影（工具由 tool/call 表达）', () => {
    const events = [
      turnStart(1),
      userMsg('跑一下'),
      assistantMsg([{ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }]),
      toolCall('c1', 'read', { path: 'a.ts' }),
      toolResult('c1', '文件内容'),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1)
    const t = p.turns[0]
    assert.equal(nodesOf(t, 'assistant-step').length, 0)
    assert.equal(nodesOf(t, 'tool-call').length, 1)
    assert.equal(t.toolCount, 1)
  })

  it('多个 text 块按序 join；空文本 user/message 不投影', () => {
    const events = [
      turnStart(1),
      userMsg(''),
      assistantMsg([{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(nodesOf(p.turns[0], 'user').length, 0)
    assert.equal(nodesOf(p.turns[0], 'assistant-step')[0].text, '第一段\n第二段')
  })
})

describe('工具配对与中断收敛', () => {
  it('tool/call + tool/result(成功) → done，resultText/resultAt 回填', () => {
    const events = [
      turnStart(1),
      toolCall('c1', 'read', { path: 'a.ts' }),
      toolResult('c1', '文件内容'),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const n = nodesOf(p.turns[0], 'tool-call')[0]
    assert.equal(n.phase, 'done')
    assert.equal(n.resultText, '文件内容')
    assert.equal(n.resultIsError, false)
    assert.equal(n.resultCode, null)
    assert.notEqual(n.resultAt, null)
    assert.equal(n.name, 'read')
    assert.equal(n.argsRaw, JSON.stringify({ path: 'a.ts' }))
  })

  it('isError 结果 → error 相位 + errorCode/reason', () => {
    const events = [
      turnStart(1),
      toolCall('c1', 'edit', { path: 'a.ts' }),
      toolResult('c1', '文件不存在', true, { error: { name: 'FsError', code: 'ENOENT', reason: 'no such file' } }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const n = nodesOf(p.turns[0], 'tool-call')[0]
    assert.equal(n.phase, 'error')
    assert.equal(n.resultCode, 'ENOENT')
    assert.equal(n.resultReason, 'no such file')
  })

  it('轮 aborted 关闭时未回结果的工具 → interrupted（不再永远转圈）', () => {
    const events = [
      turnStart(1),
      toolCall('c1', 'exec_command', { command: 'npm test' }),
      turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns[0].status, 'aborted')
    const n = nodesOf(p.turns[0], 'tool-call')[0]
    assert.equal(n.phase, 'interrupted')
    assert.equal(n.resultCode, 'interrupted')
    assert.equal(n.resultIsError, true)
  })

  it('孤儿 tool/result（call 在未加载页）忽略不崩', () => {
    const events = [
      turnStart(1),
      toolResult('ghost', '结果'),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    // 孤儿结果不产生节点；该轮无可见节点 → 不发射
    assert.equal(p.turns.length, 0)
  })

  it('前一轮未闭合（崩溃截断）：turn/start 直接开新轮 → 前轮合成 interrupted', () => {
    const events = [
      turnStart(1),
      userMsg('第一问'),
      toolCall('c1', 'read', { path: 'x' }),
      turnStart(2), // 没有 turn/end(1)
      userMsg('第二问'),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 2)
    assert.equal(p.turns[0].status, 'interrupted')
    assert.equal(nodesOf(p.turns[0], 'tool-call')[0].phase, 'interrupted')
    assert.equal(p.turns[1].status, 'running')
    assert.equal(p.runningIndex, 1)
  })
})

describe('surfaceOp=replace（用户删除折叠）', () => {
  it('message-delete 载体的 replace：区间内节点被过滤；区间外保留', () => {
    const base = [
      turnStart(1),
      userMsg('旧问题一'),
      assistantMsg([{ type: 'text', text: '旧回答一' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('新问题'),
      assistantMsg([{ type: 'text', text: '新回答' }]),
    ]
    // 用户主动删除 [旧问题一, 旧回答一]：replace 挂在 message-delete 载体上（2026-11-06
    // 收紧：只有用户删除才折叠投影节点；压缩 checkpoint 的 replace 不折——历史照常投影，
    // 压缩位置由 compactions 分隔线表达）
    const del = userMsg('删除载体', undefined, { kind: 'dasep-message-delete' })
    del.surfaceOp = { op: 'replace', startSeq: base[1].seq, endSeq: base[2].seq }
    const events = [...base, del]
    const p = projectChat(events)
    // 轮 1 的可见节点全被折叠 → 已完成空轮不发射，只剩轮 2
    assert.equal(p.turns.length, 1)
    const t2 = p.turns[0]
    assert.equal(t2.key, 't:2')
    assert.equal(nodesOf(t2, 'user').length, 1)
    assert.equal(nodesOf(t2, 'assistant-step')[0].text, '新回答')
  })

  it('compact-checkpoint 载体的 replace：不折叠投影节点（2026-11-06 收紧）', () => {
    const base = [
      turnStart(1),
      userMsg('旧问题一'),
      assistantMsg([{ type: 'text', text: '旧回答一' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('新问题'),
      assistantMsg([{ type: 'text', text: '新回答' }]),
    ]
    const cp = userMsg('已压缩的上下文', undefined, { kind: 'compact-checkpoint' })
    cp.surfaceOp = { op: 'replace', startSeq: base[1].seq, endSeq: base[2].seq }
    const p = projectChat([...base, cp])
    // 压缩折叠不再作用于投影：轮 1 照常发射（历史保留，压缩位置由 compactions 表达）
    assert.equal(p.turns.length, 2)
    assert.equal(p.turns[0].key, 't:1')
    assert.equal(nodesOf(p.turns[0], 'assistant-step')[0].text, '旧回答一')
  })
})

/* ── compaction/summary（压缩摘要块，2026-11-06 修复「压缩后历史消失」） ── */
const compactionStart = (id: string, seq?: number) =>
  ev('compaction/start', { compactionId: id }, seq === undefined ? undefined : { seq })
const compactionEnd = (id: string, seq?: number) =>
  ev('compaction/end', { compactionId: id }, seq === undefined ? undefined : { seq })
const compactionSummary = (
  id: string,
  opts: { summary?: string; shadowedSeqs?: number[]; shadowedTokenCount?: number },
  seq?: number,
) =>
  ev(
    'compaction/summary',
    {
      compactionId: id,
      ...(opts.summary !== undefined ? { summary: [{ type: 'text', text: opts.summary }] } : {}),
      ...(opts.shadowedSeqs !== undefined ? { shadowedSeqs: opts.shadowedSeqs } : {}),
      ...(opts.shadowedTokenCount !== undefined ? { shadowedTokenCount: opts.shadowedTokenCount } : {}),
    },
    seq === undefined ? undefined : { seq },
  )
/** compaction checkpoint：user/message + surfaceOp=replace + source.kind=compact-checkpoint。
 *  手动 /compact 的 checkpoint 额外带 sourceCommandId（真源 904 有、自动压缩 1153 无）。 */
const compactCheckpoint = (
  id: string,
  range: { start: number; end: number },
  seq?: number,
  sourceCommandId?: string,
): ProjectionEvent => {
  const e = ev(
    'user/message',
    {
      id: `msg-cp-${seq ?? 0}`,
      role: 'user',
      content: [{ type: 'text', text: '已压缩的上下文' }],
      source: {
        kind: 'compact-checkpoint',
        compactionId: id,
        ...(sourceCommandId !== undefined ? { sourceCommandId } : {}),
      },
    },
    seq === undefined ? undefined : { seq },
  )
  e.surfaceOp = { op: 'replace', startSeq: range.start, endSeq: range.end }
  return e
}

describe('compaction/summary（压缩摘要块）', () => {
  it('summary + checkpoint → 投影出 CompactionSummary，被折叠轮历史保留（2026-11-06 收紧）', () => {
    const base = [
      turnStart(1),
      userMsg('旧问题一'),
      assistantMsg([{ type: 'text', text: '旧回答一' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('新问题'),
      assistantMsg([{ type: 'text', text: '新回答' }]),
    ]
    const startSeq = base[1].seq
    const endSeq = base[2].seq
    const cid = 'cp-1'
    const checkpoint = compactCheckpoint(cid, { start: startSeq, end: endSeq })
    const events = [
      ...base,
      compactionStart(cid),
      compactionSummary(cid, { summary: '这是一段**摘要**', shadowedSeqs: [startSeq, endSeq], shadowedTokenCount: 1234 }),
      checkpoint,
      compactionEnd(cid),
    ]
    const p = projectChat(events)
    // 压缩 replace 不再折投影节点：轮 1 历史照常发射（压缩位置由 compactions 分隔线表达）
    assert.equal(p.turns.length, 2)
    assert.equal(p.turns[0].key, 't:1')
    assert.equal(p.turns[1].key, 't:2')
    // 摘要块 1 个，seq = checkpoint seq，meta 正确
    assert.equal(p.compactions.length, 1)
    const c = p.compactions[0]
    assert.equal(c.summary, '这是一段**摘要**')
    assert.equal(c.shadowedItemCount, 2)
    assert.equal(c.shadowedTokenCount, 1234)
    assert.equal(c.seq, checkpoint.seq)
  })

  it('只 start/end 没有 summary 的压缩（无实际折叠）→ 仍投影占位块，meta 为 null', () => {
    const base = [turnStart(1), userMsg('问题'), assistantMsg([{ type: 'text', text: '答' }]), turnEnd(1, { kind: 'completed' })]
    const cid = 'cp-x'
    const checkpoint = compactCheckpoint(cid, { start: 0, end: 0 }) // 区间不命中任何节点
    const events = [...base, compactionStart(cid), checkpoint, compactionEnd(cid)]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1) // 轮 1 保留
    assert.equal(p.compactions.length, 1)
    const c = p.compactions[0]
    assert.equal(c.summary, null)
    assert.equal(c.shadowedItemCount, null)
    assert.equal(c.shadowedTokenCount, null)
    assert.equal(c.seq, checkpoint.seq)
  })

  it('多次压缩 → compactions 按 seq 升序，且各自 meta 正确', () => {
    const base = [
      turnStart(1), userMsg('q1'), assistantMsg([{ type: 'text', text: 'a1' }]), turnEnd(1, { kind: 'completed' }),
      turnStart(2), userMsg('q2'), assistantMsg([{ type: 'text', text: 'a2' }]), turnEnd(2, { kind: 'completed' }),
      turnStart(3), userMsg('q3'), assistantMsg([{ type: 'text', text: 'a3' }]), turnEnd(3, { kind: 'completed' }),
    ]
    const cp1 = compactCheckpoint('c1', { start: base[1].seq, end: base[2].seq })
    const cp2 = compactCheckpoint('c2', { start: base[5].seq, end: base[6].seq })
    const events = [
      ...base,
      compactionStart('c1'),
      compactionSummary('c1', { summary: 's1', shadowedSeqs: [base[1].seq, base[2].seq], shadowedTokenCount: 100 }),
      cp1,
      compactionEnd('c1'),
      compactionStart('c2'),
      compactionSummary('c2', { summary: 's2', shadowedSeqs: [base[5].seq, base[6].seq], shadowedTokenCount: 200 }),
      cp2,
      compactionEnd('c2'),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 2)
    assert.ok(p.compactions[0].seq <= p.compactions[1].seq)
    assert.equal(p.compactions[0].summary, 's1')
    assert.equal(p.compactions[0].shadowedTokenCount, 100)
    assert.equal(p.compactions[1].summary, 's2')
    assert.equal(p.compactions[1].shadowedTokenCount, 200)
    // 压缩 replace 不折投影 → 三轮历史全保留；compactions 仍按 seq 升序
    assert.equal(p.turns.length, 3)
    assert.equal(p.turns[0].key, 't:1')
    assert.equal(p.turns[2].key, 't:3')
  })

  it('summary 晚于 checkpoint 到达 → 块拿到 null summary（不报错）', () => {
    const base = [turnStart(1), userMsg('q'), assistantMsg([{ type: 'text', text: 'a' }]), turnEnd(1, { kind: 'completed' })]
    const checkpoint = compactCheckpoint('c', { start: base[1].seq, end: base[2].seq })
    const events = [
      ...base,
      compactionStart('c'),
      checkpoint,
      compactionSummary('c', { summary: 'late', shadowedTokenCount: 5 }),
      compactionEnd('c'),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0].summary, null)
    assert.equal(p.compactions[0].shadowedTokenCount, null)
  })

  it('无压缩事件 → compactions 为空数组（非 undefined）', () => {
    const p = projectChat([turnStart(1), userMsg('q'), assistantMsg([{ type: 'text', text: 'a' }]), turnEnd(1, { kind: 'completed' })])
    assert.ok(Array.isArray(p.compactions))
    assert.equal(p.compactions.length, 0)
  })
})

describe('边界轮', () => {
  it('空轮（只有 turn/start+end）不发射；进行中轮零节点发射', () => {
    const events = [
      turnStart(1),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1)
    assert.equal(p.turns[0].key, 't:2')
    assert.equal(p.turns[0].status, 'running')
    assert.equal(p.turns[0].nodes.length, 0)
    assert.equal(p.runningIndex, 0)
  })

  it('窗口截断：无 turn/start 的前置事件落 pre 桶，首个 turn/start 将其闭合', () => {
    const events = [
      assistantMsg([{ type: 'text', text: '半截回答' }]),
      toolResult('gone', 'x'),
      turnStart(1),
      userMsg('新问题'),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 2)
    const pre = p.turns[0]
    assert.ok(pre.key.startsWith('t:pre:'))
    // 无未完成工具 → 按 completed 闭合（历史截断，非中断）
    assert.equal(pre.status, 'completed')
    assert.equal(nodesOf(pre, 'assistant-step')[0].text, '半截回答')
    assert.equal(p.turns[1].key, 't:1')
    assert.equal(p.runningIndex, 1)
  })

  it('ignorable 事件跳过；无 seq/type 的坏记录跳过不崩', () => {
    const events: ProjectionEvent[] = [
      { type: 'x', seq: 1, time: 1, data: {}, ignorable: true },
      { time: 2, data: {} } as ProjectionEvent,
      turnStart(1),
      userMsg('你好'),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1)
    assert.equal(nodesOf(p.turns[0], 'user').length, 1)
  })
})

describe('usage 与 interrupted 标记', () => {
  it('assistant/message 带 usage → 节点提取；interrupted:true 保留', () => {
    const events = [
      turnStart(1),
      assistantMsg(
        [{ type: 'text', text: '说到一半' }],
        { interrupted: true, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: 2 } },
      ),
      turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } }),
    ]
    const p = projectChat(events)
    const a = nodesOf(p.turns[0], 'assistant-step')[0]
    assert.equal(a.interrupted, true)
    assert.deepEqual(a.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: 2 })
  })

  it('usage 缺失 / 非对象 → null', () => {
    const events = [
      turnStart(1),
      assistantMsg([{ type: 'text', text: '回答' }], { usage: 'bad' }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(nodesOf(p.turns[0], 'assistant-step')[0].usage, null)
  })

  it('error 轮提取 endMessage（message + code）', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      turnEnd(1, { kind: 'error', error: { message: 'provider 429', code: 'RATE_LIMIT' } }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns[0].status, 'error')
    // 2026-11-05 起 endMessageOf 统一走 describeModelError：已知错误码转成用户可读中文，
    // 不再把原始 message + code 拼上屏（那会显示一坨供应商 JSON）。本测试此前因路径迁移
    // + import 缺 .ts 后缀长期断链没跑过，断言停在旧口径，一并按现行口径校正。
    assert.equal(p.turns[0].endMessage, '模型限流，请稍后重试或更换模型')
  })
})

describe('轮次累计用量（TurnProjection.usage）', () => {
  it('一轮内多次模型调用 → **累加**各步 usage（不能只取末步）', () => {
    // 真实形态：读文件一轮 = 3 次调用，每次都带全量上下文（首步小、后续步递增）。
    const events = [
      turnStart(1),
      userMsg('把文件内容读出来'),
      assistantMsg([{ type: 'reasoning', text: '先 glob' }], {
        step: 1,
        usage: { inputTokens: 9828, outputTokens: 361, totalTokens: 10189 },
      }),
      toolCall('c1', 'glob', { pattern: '*.txt' }, 1, 1),
      toolResult('c1', '带读取文件列表.txt'),
      assistantMsg([{ type: 'reasoning', text: '再 read' }], {
        step: 2,
        usage: { inputTokens: 10211, outputTokens: 246, totalTokens: 10457 },
      }),
      toolCall('c2', 'read', { file_path: 'x.txt' }, 1, 2),
      toolResult('c2', '1. 员工信息'),
      assistantMsg([{ type: 'reasoning', text: '汇报' }, { type: 'text', text: '已读取' }], {
        step: 3,
        usage: { inputTokens: 10660, outputTokens: 424, totalTokens: 11084 },
      }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const u = p.turns[0].usage
    // 取末步会得到 10660（低报 2/3）；累计口径 = 30699。
    assert.deepEqual(u, {
      inputTokens: 30699,
      outputTokens: 1031,
      totalTokens: 31730,
      reasoningTokens: 0,
    })
    assert.notEqual(u?.inputTokens, 10660)
  })

  it('缺项按 0 计、非数字忽略；任一步有 usage 即返回对象', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }], { usage: { inputTokens: 7 } }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.deepEqual(p.turns[0].usage, {
      inputTokens: 7,
      outputTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
    })
  })

  it('本轮没有任何 usage（旧数据 / provider 未上报）→ null（调用方隐藏用量）', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns[0].usage, null)
  })

  it('只有 assistant-step 参与累计；工具 / 工具结果节点不加量', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'reasoning', text: '先读' }, { type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }], {
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      }),
      toolCall('c1', 'read', { file_path: 'x' }, 1, 1),
      toolResult('c1', '结果'),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.deepEqual(p.turns[0].usage, {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      reasoningTokens: 0,
    })
  })

  it('正文与思考皆空的纯 tool-call 步：不投影成节点，但 usage **照样计入**本轮累计', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }], {
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      }),
      toolCall('c1', 'read', { file_path: 'x' }, 1, 1),
      toolResult('c1', '结果'),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(nodesOf(p.turns[0], 'assistant-step').length, 0)
    assert.deepEqual(p.turns[0].usage, {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      reasoningTokens: 0,
    })
  })
})

describe('对象复用签名（引用稳定）', () => {
  it('同输入 + prev：已完成轮对象引用不变', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p1 = projectChat(events)
    const p2 = projectChat(events, p1.turns)
    assert.equal(p2.turns[0], p1.turns[0])
  })

  it('追加事件到进行中轮：只重建该轮，历史轮引用稳定', () => {
    const history = [
      turnStart(1),
      userMsg('第一问'),
      assistantMsg([{ type: 'text', text: '第一答' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p1 = projectChat(history)
    // 新一轮开始 + 流出工具调用
    const more = [
      turnStart(2),
      userMsg('第二问'),
      toolCall('c1', 'read', { path: 'x' }),
    ]
    const p2 = projectChat([...history, ...more], p1.turns)
    assert.equal(p2.turns[0], p1.turns[0]) // 历史轮复用
    assert.notEqual(p2.turns[1], undefined)
    assert.equal(p2.turns[1].status, 'running')
    // 工具结果回填：只改活跃轮内容
    const p3 = projectChat([...history, ...more, toolResult('c1', '内容')], p2.turns)
    assert.equal(p3.turns[0], p1.turns[0]) // 历史轮仍复用
    assert.notEqual(p3.turns[1], p2.turns[1]) // 活跃轮重建
    assert.equal(nodesOf(p3.turns[1], 'tool-call')[0].phase, 'done')
  })

  it('gap 补拉插队（段长变化、节点数不变）使复用失效，内容正确回填', () => {
    // 场景：事件流跳号——tool/call(seq3) 与 assistant/message(seq15) 之间缺 4-14；
    // 该轮 lastSeq=15、节点 3 个。补拉插入 tool/result(seq4)：节点数不变（回填进已有工具），
    // 但段长 +1 → 复用失效，且工具从 running 变 done。
    const head: ProjectionEvent[] = [
      ev('turn/start', { turn: 1 }, { seq: 1 }),
      ev('user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: '问' }], source: { kind: 'user' } }, { seq: 2 }),
      ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"x"}' }, { seq: 3 }),
      ev('assistant/message', { turn: 1, step: 2, message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: '中间输出' }], source: { provider: 'p', model: 'm' } } }, { seq: 15 }),
    ]
    const p1 = projectChat(head)
    const t1 = p1.turns[0]
    assert.equal(nodesOf(t1, 'tool-call')[0].phase, 'running')
    const repaired = ev('tool/result', { turn: 1, step: 1, message: { id: 't', role: 'tool', content: [{ type: 'text', text: '补拉回的结果' }], source: { kind: 'tool', callId: 'c1' }, isError: false } }, { seq: 4 })
    const merged = [...head.slice(0, 3), repaired, ...head.slice(3)]
    const p2 = projectChat(merged, p1.turns)
    // 段长变化 → 不复用（即使节点数与 lastSeq 均相同）
    assert.notEqual(p2.turns[0], t1)
    assert.equal(p2.turns[0].nodes.length, t1.nodes.length)
    // 且内容正确：工具已配对完成
    assert.equal(nodesOf(p2.turns[0], 'tool-call')[0].phase, 'done')
    assert.equal(nodesOf(p2.turns[0], 'tool-call')[0].resultText, '补拉回的结果')
  })

  it('删除载体的 surfaceOp replace 出现 → replaceEpoch 变化，全部轮重建；压缩 checkpoint 不触发', () => {
    const history = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p1 = projectChat(history)
    // 压缩 checkpoint 的 replace：不折投影、不触发重建（历史保留，2026-11-06 收紧）
    const checkpoint = userMsg('compact', undefined, { kind: 'compact-checkpoint' })
    checkpoint.surfaceOp = { op: 'replace', startSeq: history[1].seq, endSeq: history[2].seq }
    const p2 = projectChat([...history, checkpoint], p1.turns)
    assert.equal(p2.turns.length, 1)
    assert.equal(p2.turns[0], p1.turns[0]) // replaceEpoch 未变 + 内容未变 → 引用复用

    // 删除载体的 replace：历史轮（非最后一轮）节点被折叠 + replaceEpoch 变化 → 轮对象重建
    const del = userMsg('deleted', undefined, { kind: 'dasep-message-delete' })
    del.surfaceOp = { op: 'replace', startSeq: history[1].seq, endSeq: history[2].seq }
    const later = [
      turnStart(2),
      userMsg('第二问'),
      assistantMsg([{ type: 'text', text: '第二答' }]),
      turnEnd(2, { kind: 'completed' }),
    ]
    const p3 = projectChat([...history, ...later, del], p2.turns)
    // 轮 1 可见节点全部被折叠 → 不发射；轮 2 保留
    assert.equal(p3.turns.length, 1)
    assert.equal(p3.turns[0].key, 't:2')
  })
})

describe('杂项', () => {
  it('空事件流 → 空投影', () => {
    const p = projectChat([])
    assert.equal(p.turns.length, 0)
    assert.equal(p.runningIndex, null)
  })

  it('多轮顺序与 turn 字段（节点带轮号，不靠消息序列推导）', () => {
    const events = [
      turnStart(1),
      userMsg('一'),
      assistantMsg([{ type: 'text', text: '答一' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('二'),
      turnEnd(2, { kind: 'max-tokens' }),
    ]
    const p = projectChat(events)
    assert.equal(p.turns.length, 2)
    assert.equal(p.turns[0].turn, 1)
    assert.equal(p.turns[1].turn, 2)
    assert.equal(p.turns[1].status, 'max-tokens')
    assert.equal(nodesOf(p.turns[1], 'user')[0].turn, 2)
  })
})

describe('累计用量与对象复用（引用稳定性）', () => {
  it('仅用量变化的不可见步骤到达 → 复用失效，用量更新（不能停在旧值）', () => {
    const first = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'reasoning', text: '想' }], {
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      }),
    ]
    const p1 = projectChat(first)
    assert.equal(p1.turns[0].usage?.inputTokens, 100)

    // 追加一个「正文/思考皆空」的纯 tool-call 步：节点数、段长都不变，只有 usage 变。
    const tail = [
      ...first,
      assistantMsg([{ type: 'tool-call', callId: 'c1', name: 'read', arguments: '{}' }], {
        step: 2,
        usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
      }),
      toolCall('c1', 'read', { file_path: 'x' }, 1, 2),
      toolResult('c1', '结果'),
    ]
    const p2 = projectChat(tail, p1.turns)
    assert.notEqual(p2.turns[0], p1.turns[0])
    assert.deepEqual(p2.turns[0].usage, {
      inputTokens: 300,
      outputTokens: 30,
      totalTokens: 330,
      reasoningTokens: 0,
    })
  })

  it('事件未变 → 用量轮对象引用稳定（memo 有效）', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }], { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p1 = projectChat(events)
    const p2 = projectChat(events, p1.turns)
    assert.equal(p2.turns[0], p1.turns[0])
    assert.equal(p2.turns[0].usage?.inputTokens, 5)
  })
})

/* ── 本轮模型（2026-11-06「每条回复的头后面加上使用的模型名」） ──────────
 * 真源只有 request/header 的 data.header.config；model/selection 是各 agent / 工具
 * 各自广播的选择（实测同一段里两个模型反复交替），绝不能拿来当本轮模型。 */

/** 造一条 request/header（DSH 真实形状：data.header.config.{provider,model}）。 */
const reqHeader = (provider: string, model: string, seq?: number) =>
  ev('request/header', { header: { config: { provider, model } } }, seq === undefined ? undefined : { seq })
/** 造一条 model/selection 噪音事件。 */
const modelSelection = (provider: string, model: string) =>
  ev('model/selection', { provider, model })

describe('本轮模型（request/header → TurnProjection.model）', () => {
  it('轮内 request/header → 记录该次请求的真实 provider/model', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问'),
      reqHeader('intern-s1', 'intern-s1'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ])
    assert.deepEqual(p.turns[0]?.model, { provider: 'intern-s1', model: 'intern-s1' })
  })

  it('轮内多次 header（工具调用后重新请求）取最后一次', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问'),
      reqHeader('intern-s1', 'intern-s1'),
      assistantMsg([{ type: 'text', text: '中间输出' }]),
      reqHeader('zhipu', 'GLM-4.7-Flash'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ])
    assert.deepEqual(p.turns[0]?.model, { provider: 'zhipu', model: 'GLM-4.7-Flash' })
  })

  it('后续轮没有 header → 继承最近一次已知模型', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问1'),
      reqHeader('intern-s1', 'intern-s1'),
      assistantMsg([{ type: 'text', text: '答1' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('问2'),
      assistantMsg([{ type: 'text', text: '答2' }]),
      turnEnd(2, { kind: 'completed' }),
    ])
    assert.equal(p.turns.length, 2)
    assert.deepEqual(p.turns[1]?.model, { provider: 'intern-s1', model: 'intern-s1' })
  })

  it('切换模型后：历史轮保持旧模型，新轮显示新模型', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问1'),
      reqHeader('intern-s1', 'intern-s1'),
      assistantMsg([{ type: 'text', text: '答1' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      userMsg('问2'),
      reqHeader('zhipu', 'GLM-4.7-Flash'),
      assistantMsg([{ type: 'text', text: '答2' }]),
      turnEnd(2, { kind: 'completed' }),
    ])
    assert.equal(p.turns[0]?.model?.model, 'intern-s1')
    assert.equal(p.turns[1]?.model?.model, 'GLM-4.7-Flash')
  })

  it('turn/end 之后的 header 只更新继承值，不回头改上一轮', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问1'),
      assistantMsg([{ type: 'text', text: '答1' }]),
      turnEnd(1, { kind: 'completed' }),
      reqHeader('zhipu', 'GLM-4.7-Flash'),
      turnStart(2),
      userMsg('问2'),
      assistantMsg([{ type: 'text', text: '答2' }]),
      turnEnd(2, { kind: 'completed' }),
    ])
    assert.equal(p.turns[0]?.model, null)
    assert.equal(p.turns[1]?.model?.model, 'GLM-4.7-Flash')
  })

  it('model/selection 噪音不参与判定（只认 request/header）', () => {
    const p = projectChat([
      modelSelection('zhipu', 'GLM-4.7-Flash'),
      turnStart(1),
      modelSelection('intern-s1', 'intern-s1'),
      modelSelection('zhipu', 'GLM-4.7-Flash'),
      userMsg('问'),
      reqHeader('intern-s1', 'intern-s1'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ])
    assert.deepEqual(p.turns[0]?.model, { provider: 'intern-s1', model: 'intern-s1' })
  })

  it('窗口内从未见过 header → model 为 null（渲染层不显徽标，不拿默认模型冒充）', () => {
    const p = projectChat([
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }]),
      turnEnd(1, { kind: 'completed' }),
    ])
    assert.equal(p.turns[0]?.model, null)
  })

  it('header 到达使签名变化 → 轮对象重建，model 不停在旧值', () => {
    const base = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '答' }]),
    ]
    const p1 = projectChat(base)
    assert.equal(p1.turns[0]?.model, null)
    const p2 = projectChat([...base, reqHeader('zhipu', 'GLM-4.7-Flash')], p1.turns)
    assert.notEqual(p2.turns[0], p1.turns[0])
    assert.equal(p2.turns[0]?.model?.model, 'GLM-4.7-Flash')
  })
})

describe('assistant 正文杂散标签剥离（2026-11-06 问题4，真源 session-9bcb88a5）', () => {
  it('正文块整块只有 </think> → 剥完为空，不投影成节点（只剩思考时仍投影）', () => {
    const events = [
      turnStart(1),
      userMsg('解析代码'),
      assistantMsg([{ type: 'reasoning', text: '好的，用户让我解析…' }, { type: 'text', text: '</think>\n\n\n' }]),
      assistantMsg([{ type: 'text', text: '正常回答' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const steps = nodesOf(p.turns[0], 'assistant-step')
    assert.equal(steps.length, 2)
    assert.equal(steps[0].text, '') // </think> 剥掉后正文为空（思考仍保留）
    assert.equal(steps[1].text, '正常回答')
  })

  it('正文开头 <ref>\\n</think> 组合剥掉，正文保留；正文中段标签不动', () => {
    const events = [
      turnStart(1),
      userMsg('解析代码'),
      assistantMsg([{ type: 'text', text: '<ref>\n</think>\n\n以下是代码解析结果：A</think>B' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const steps = nodesOf(p.turns[0], 'assistant-step')
    assert.equal(steps.length, 1)
    assert.equal(steps[0].text, '以下是代码解析结果：A</think>B') // 只剥开头，中段保留
  })
})

describe('压缩夹在执行中轮次（2026-11-06 问题1/2 真机复现：replace 覆盖当前轮 user）', () => {
  it('checkpoint replace 覆盖当前轮 user 消息 → 轮节点、startAt/时长、用量全保留', () => {
    const head = [
      turnStart(1),
      userMsg('代码解析请求'),
      assistantMsg([{ type: 'reasoning', text: '先想想' }]),
      toolCall('c1', 'glob', { path: 'x' }),
      toolResult('c1', '执行成功！'),
      assistantMsg([{ type: 'text', text: '第一遍完整输出' }]),
      assistantMsg([{ type: 'text', text: '第二遍输出' }], { usage: { inputTokens: 900, outputTokens: 500, totalTokens: 1400 } }),
    ]
    // 压缩折叠前缀把当前轮的 user 消息（head[1].seq）也罩进去（真机 replace [14,492] 复刻）
    const checkpoint = compactCheckpoint('cp-mid', { start: head[1].seq, end: head[1].seq })
    const events = [...head, checkpoint, turnEnd(1, { kind: 'completed' })]
    const p = projectChat(events)
    assert.equal(p.turns.length, 1)
    const t = p.turns[0]
    // user 节点保留（不再被压缩 replace 折掉）→ useTurns 不会产出孤儿 ai 轮
    assert.equal(nodesOf(t, 'user').length, 1)
    assert.equal(nodesOf(t, 'assistant-step').length, 3)
    // 轮时间与用量完整 → 执行块「共用时/共消耗」有数
    assert.equal(t.startSeq, head[0].seq)
    assert.ok(t.startAt !== null && t.endAt !== null && t.endAt >= t.startAt)
    assert.equal(t.usage?.inputTokens, 900)
    assert.equal(t.usage?.outputTokens, 500)
    // 压缩分隔线仍投影
    assert.equal(p.compactions.length, 1)
  })
})

describe('每次成功压缩各留一条（2026-11-06 定版：在哪里压缩就显示在哪里）', () => {
  it('新 checkpoint 的 replace 区间覆盖旧 checkpoint → 两条都保留、各自 seq 正确', () => {
    const head = [
      turnStart(1),
      userMsg('第一问'),
      assistantMsg([{ type: 'text', text: '答复一' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    // 真源复刻：session-69d39af5 第二个 checkpoint 的 [904,1148] 覆盖第一个的 seq 904；
    // session-a218b81b 第二个 checkpoint 的 [190,190] 正好是第一个 checkpoint 自身。
    const first = compactCheckpoint('cp-1', { start: 1, end: head[0].seq + 2 })
    const second = compactCheckpoint('cp-2', { start: first.seq, end: first.seq + 10 }, first.seq + 20)
    const p = projectChat([...head, first, second])
    assert.equal(p.compactions.length, 2)
    assert.equal(p.compactions[0].seq, first.seq)
    assert.equal(p.compactions[1].seq, second.seq)
    // 两次都在轮外（无 compaction/start、无 open 轮）→ 都是手动压缩，走时间线分隔线
    assert.ok(p.compactions.every((c) => c.turn === null))
    assert.ok(p.compactions.every((c) => c.origin === 'manual'))
    // 普通消息节点照常保留（压缩不剔视图）
    assert.equal(p.turns.length, 1)
    assert.equal(nodesOf(p.turns[0], 'user').length, 1)
    assert.equal(nodesOf(p.turns[0], 'assistant-step').length, 1)
  })
})

describe('压缩归属分流（2026-11-07：自动压缩只进执行块 / 手动压缩留时间线）', () => {
  it('compaction/start 带 turn=N → 该轮投出 compaction 节点，位置在 user 消息之前', () => {
    const events = [
      turnStart(1),
      userMsg('第一问'),
      assistantMsg([{ type: 'text', text: '答复一' }]),
      turnEnd(1, { kind: 'completed' }),
      turnStart(2),
      ev('compaction/start', { compactionId: 'auto-1', turn: 2 }),
      ev('compaction/summary', {
        compactionId: 'auto-1',
        summary: [{ type: 'text', text: '压缩摘要' }],
        shadowedSeqs: [1, 2, 3],
        shadowedTokenCount: 1234,
      }),
      compactCheckpoint('auto-1', { start: 1, end: 4 }),
      userMsg('第二问'),
      assistantMsg([{ type: 'text', text: '答复二' }]),
      turnEnd(2, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0]!.origin, 'auto')
    assert.equal(p.compactions[0]!.turn, 2)
    assert.equal(p.compactions[0]!.startSeq, 1)
    assert.equal(p.compactions[0]!.endSeq, 4)
    assert.equal(p.compactions[0]!.summary, '压缩摘要')
    const t2 = p.turns.find((t) => t.turn === 2)
    const cps = nodesOf(t2, 'compaction')
    assert.equal(cps.length, 1)
    const users = nodesOf(t2, 'user')
    assert.ok(Number(cps[0]!.seq) < Number(users[0]!.seq), '压缩步骤必须排在本轮提问之前')
  })

  it('手动 /compact（start.turn=null）即使落在进行中轮也不误判为自动压缩', () => {
    const events = [
      turnStart(1),
      userMsg('第一问'),
      ev('compaction/start', { compactionId: 'manual-1', sourceCommandId: 'cmd-1', turn: null }),
      compactCheckpoint('manual-1', { start: 1, end: 2 }, undefined, 'cmd-1'),
      assistantMsg([{ type: 'text', text: '答复一' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0]!.origin, 'manual')
    assert.equal(p.compactions[0]!.turn, null)
    assert.equal(nodesOf(p.turns.find((t) => t.turn === 1), 'compaction').length, 0)
  })

  it('真源复刻 session-69d39af5：904 手动 / 1153 自动，来源与落点各不相同', () => {
    const events = [
      turnStart(1),
      userMsg('第一问'),
      assistantMsg([{ type: 'text', text: '答复一' }]),
      turnEnd(1, { kind: 'completed' }),
      // 12:52 轮外手动 /compact：turn=null + checkpoint 带 sourceCommandId
      ev('compaction/start', { compactionId: 'manual-904', sourceCommandId: 'cmd-5', turn: null }),
      compactCheckpoint('manual-904', { start: 1, end: 4 }, undefined, 'cmd-5'),
      ev('compaction/end', { compactionId: 'manual-904', turn: null }),
      // 18:32 模型推理自动压缩：turn14 pre-step，checkpoint 无 sourceCommandId
      turnStart(14),
      ev('compaction/start', { compactionId: 'auto-1153', turn: 14 }),
      compactCheckpoint('auto-1153', { start: 5, end: 10 }),
      ev('compaction/end', { compactionId: 'auto-1153', turn: 14 }),
      userMsg('第二问'),
      assistantMsg([{ type: 'text', text: '答复二' }]),
      turnEnd(14, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 2)
    assert.equal(p.compactions[0]!.origin, 'manual')
    assert.equal(p.compactions[0]!.turn, null)
    assert.equal(p.compactions[1]!.origin, 'auto')
    assert.equal(p.compactions[1]!.turn, 14)
    // 只有自动压缩那次进执行块；手动压缩不投节点、只留时间线分隔线
    assert.equal(nodesOf(p.turns.find((t) => t.turn === 14), 'compaction').length, 1)
    assert.equal(nodesOf(p.turns.find((t) => t.turn === 1), 'compaction').length, 0)
  })

  it('窗口截断：start 事件不在窗口，checkpoint 落在 running 轮内 → 仍判自动压缩', () => {
    const events = [
      turnStart(1),
      compactCheckpoint('cp-trunc', { start: 1, end: 4 }),
      userMsg('提问'),
      assistantMsg([{ type: 'text', text: '答复' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0]!.origin, 'auto')
    assert.equal(p.compactions[0]!.turn, 1)
    assert.equal(nodesOf(p.turns[0], 'compaction').length, 1)
  })

  it('归属轮被截断：start 声明 turn=14 但 checkpoint 落在 turn=3 → origin 仍是 auto', () => {
    const events = [
      turnStart(3),
      ev('compaction/start', { compactionId: 'auto-x', turn: 14 }),
      compactCheckpoint('auto-x', { start: 1, end: 4 }),
      userMsg('提问'),
      turnEnd(3, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0]!.origin, 'auto')
    assert.equal(p.compactions[0]!.turn, null, '归属轮不在窗口时 turn 回落 null')
    assert.equal(nodesOf(p.turns[0], 'compaction').length, 1, '绝不因为 turn=null 就从执行块消失')
  })

  it('手动 /compact 的 checkpoint 带 sourceCommandId，即使落在 running 轮内也是 manual', () => {
    const events = [
      turnStart(1),
      compactCheckpoint('manual-cp', { start: 1, end: 2 }, undefined, 'cmd-9'),
      userMsg('提问'),
      assistantMsg([{ type: 'text', text: '答复' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    assert.equal(p.compactions.length, 1)
    assert.equal(p.compactions[0]!.origin, 'manual')
    assert.equal(p.compactions[0]!.turn, null)
    assert.equal(nodesOf(p.turns[0], 'compaction').length, 0)
  })
})

describe('intern-s1 工具调用 token 清洗（2026-11-06 问题2）', () => {
  it('reasoning 里的 <|action_start|> 块转成 json 代码块；代码示例原样保留', () => {
    const reasoning = '先想一下要调用哪个工具。\n\n<|action_start|><|plugin|>\n{\n  "name": "glob",\n  "parameters": { "pattern": "**/*" }\n}\n<|action_end|>'
    const text = '以下是 Maven 依赖：\n<dependency>\n  <groupId>x</groupId>\n</dependency>\nList<String> list = new ArrayList<>();'
    const events = [
      turnStart(1),
      userMsg('解析代码'),
      assistantMsg([{ type: 'reasoning', text: reasoning }, { type: 'text', text }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const steps = nodesOf(p.turns[0], 'assistant-step')
    assert.equal(steps.length, 1)
    const r = String(steps[0].reasoning ?? '')
    assert.ok(!r.includes('<|action_start|>'), 'action_start 不应泄漏')
    assert.ok(!r.includes('<|plugin|>'), 'plugin 不应泄漏')
    assert.ok(!r.includes('<|action_end|>'), 'action_end 不应泄漏')
    assert.ok(r.includes('```json'), '调用内容要正常显示为代码块')
    assert.ok(r.includes('"name": "glob"') || r.includes('"name":"glob"'), '调用内容不丢')
    assert.ok(r.includes('先想一下要调用哪个工具'), '其余思考正文保留')
    const t = String(steps[0].text ?? '')
    assert.ok(t.includes('<dependency>'), 'Maven 标签不能被误伤')
    assert.ok(t.includes('List<String>'), 'Java 泛型不能被误伤')
    assert.ok(t.includes('new ArrayList<>()'), 'Java 菱形泛型不能被误伤')
  })

  it('未闭合 / 单独泄漏的 token 删掉字面量，其余正文原样', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '开头<|plugin|>正文<|action_start|>结尾' }]),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const steps = nodesOf(p.turns[0], 'assistant-step')
    assert.equal(steps[0].text, '开头正文结尾')
  })
})

describe('中间输出 / 最终答复分流（2026-11-18 补强）', () => {
  it('工具调用走独立事件、正文块里看不到 tool-call 时，靠轮内位置也能认出中间输出', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([{ type: 'text', text: '先探测一下' }], { step: 1 }),
      toolCall('c1', 'read', {}, 1, 1),
      assistantMsg([{ type: 'text', text: '这是最终答复' }], { step: 2 }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const p = projectChat(events)
    const t = p.turns[0]
    const steps = nodesOf(t, 'assistant-step')
    assert.equal(steps.length, 2)
    // 旧判据只看内容块里的 tool-call，这里必然是 false —— 正是误判的根源。
    assert.equal(steps[0].hasToolCalls, false)
    assert.equal(isIntermediateReplySeq(t, steps[0].seq as number), true)
    assert.equal(isIntermediateReplySeq(t, steps[1].seq as number), false)
  })

  it('最后一条正文仍带工具调用 → 整轮没有最终答复，也按中间输出处理', () => {
    const events = [
      turnStart(1),
      userMsg('问'),
      assistantMsg([
        { type: 'text', text: '边说边做' },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' },
      ], { step: 1 }),
      turnEnd(1, { kind: 'completed' }),
    ]
    const t = projectChat(events).turns[0]
    const step = nodesOf(t, 'assistant-step')[0]
    assert.equal(step.hasToolCalls, true)
    assert.equal(isIntermediateReplySeq(t, step.seq as number), true)
  })

  it('无投影 / 无 seq → 非中间输出（保持原显示，不误吞）', () => {
    assert.equal(isIntermediateReplySeq(null, 1), false)
    assert.equal(isIntermediateReplySeq(undefined, 1), false)
    assert.equal(isIntermediateReplySeq(projectChat([turnStart(1)]).turns[0], null), false)
  })
})

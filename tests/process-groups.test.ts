/**
 * processGroups 分组纯函数测试（P1-A）。
 *
 * 跑法：node --test tests/process-groups.test.ts
 * 零测试依赖；processGroups.ts 零 runtime import。
 *
 * 覆盖重点：
 *   1. 工具类别映射（read/write/edit/command/web/subagent/…）
 *   2. 工具类别变化不拆组（read → grep → read 同组，「读取 3 次」）
 *   3. 有正文的 assistant 回复拆组（之后重新起组）
 *   4. 推理作为组内 reasoning 成员、不单独起组
 *   5. 摘要排序：次数降序、同数按首现；取前三
 *   6. 实时标题：running 工具 →「正在读取 foo.ts」；无 running → null
 *   7. 参数摘要：字段优先级取第一个非空；空白合并；非对象 raw 兜底
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  groupTurn,
  summarizeToolArgs,
  toolCategory,
  type ProcessGroup,
} from '../dasep-component/src/chat-view/components/chat/projection/processGroups.ts'
import type { TurnProjection, ToolCallNode, ChatNode } from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

/* ── 构造助手 ── */

let SEQ = 100
function nextSeq(): number { return ++SEQ }

function tool(name: string, argsRaw: string, phase: ToolCallNode['phase'] = 'done'): ToolCallNode {
  return {
    kind: 'tool-call',
    key: `tc:${nextSeq()}`,
    seq: SEQ,
    at: 1000 + SEQ,
    turn: 1,
    step: 1,
    callId: `c-${SEQ}`,
    name,
    argsRaw,
    phase,
    resultText: '',
    resultAt: phase === 'done' || phase === 'error' ? 2000 + SEQ : null,
    resultIsError: phase === 'error',
    resultCode: phase === 'error' ? 'E' : null,
    resultReason: phase === 'error' ? 'x' : null,
  }
}

function reasoning(text: string): ChatNode {
  return { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 1, text: '', reasoning: text, hasToolCalls: false, interrupted: false, usage: null }
}

function reply(text: string, step = 2): ChatNode {
  return { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step, text, reasoning: '', hasToolCalls: false, interrupted: false, usage: null }
}

function userNode(text: string): ChatNode {
  return { kind: 'user', key: `u:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 0, text }
}

function turnOf(nodes: ChatNode[], status: TurnProjection['status'] = 'completed'): TurnProjection {
  return {
    turn: 1,
    key: 't:1',
    status,
    startSeq: nodes[0]?.seq ?? 1,
    endSeq: status === 'completed' ? nodes[nodes.length - 1]?.seq ?? 1 : null,
    startAt: nodes[0]?.at ?? 1000,
    endAt: status === 'completed' ? (nodes[nodes.length - 1]?.at ?? 1000) : null,
    endMessage: null,
    nodes,
    toolCount: nodes.filter((n) => n.kind === 'tool-call').length,
    usage: null,
    signature: 'x',
  }
}

const summaryOf = (g: ProcessGroup): string => g.summary
const tools = (g: ProcessGroup): ToolCallNode[] => g.members.filter((m) => m.kind === 'tool').map((m) => (m as { tool: ToolCallNode }).tool)

describe('工具类别映射', () => {
  it('高频工具名精确归类', () => {
    assert.equal(toolCategory('read'), 'read')
    assert.equal(toolCategory('grep'), 'read')
    assert.equal(toolCategory('glob'), 'read')
    assert.equal(toolCategory('write'), 'write')
    assert.equal(toolCategory('str_replace_editor'), 'edit')
    assert.equal(toolCategory('exec_command'), 'command')
    assert.equal(toolCategory('bash'), 'command')
    assert.equal(toolCategory('web_search'), 'web')
    assert.equal(toolCategory('web_fetch'), 'web')
    assert.equal(toolCategory('subagent'), 'subagent')
    assert.equal(toolCategory('ask_user'), 'question')
    assert.equal(toolCategory('plan'), 'plan')
    assert.equal(toolCategory('whatever_unknown'), 'other')
  })

  it('前缀归类与大小写归一化', () => {
    assert.equal(toolCategory('subagent_read-docs'), 'subagent')
    assert.equal(toolCategory('Terminal_Execute'), 'command')
    assert.equal(toolCategory('SearchFiles'), 'search')
  })
})

describe('分组规则', () => {
  it('工具类别变化不拆组：read→grep→read 同一组「读取 3 次」', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      tool('grep', '{"pattern":"x"}'),
      tool('read', '{"path":"b.ts"}'),
    ]))
    assert.equal(groups.length, 1)
    assert.equal(summaryOf(groups[0]), '读取 3 次')
    assert.equal(groups[0].toolCount, 3)
    assert.equal(tools(groups[0]).length, 3)
  })

  it('类别混合：read ×2 + exec_command → 「读取 2 次、命令 1 次」（次数降序）', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      tool('exec_command', '{"command":"npm test"}'),
      tool('read', '{"path":"b.ts"}'),
    ]))
    assert.equal(groups.length, 1)
    assert.equal(summaryOf(groups[0]), '读取 2 次、命令 1 次')
  })

  it('每个带正文/思考的 assistant 步骤开新组（最终答复不进过程组，2026-11-07 定版）', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      reply('中间输出：找到相关代码', 1),
      tool('read', '{"path":"b.ts"}'),
      reply('最终答案：完成了', 2),
    ]))
    // 最终答复正文交给气泡 → 只有前置工具组 + 中间输出组
    assert.equal(groups.length, 2)
    assert.equal(groups[0].toolCount, 1)
    assert.equal(groups[1].toolCount, 1)
    assert.equal(groups[1].members[0].kind, 'reply')
    assert.equal((groups[1].members[0] as { node: { text: string } }).node.text, '中间输出：找到相关代码')
    assert.ok(groups.every((g) => !g.members.some(
      (m) => m.kind === 'reply' && (m as { node: { text: string } }).node.text === '最终答案：完成了',
    )))
  })

  it('步号 = 组首 assistant 节点的 DSH step；前置工具组无步号（null）', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      reply('中间输出', 1),
      tool('glob', '{}'),
      reply('最终答案', 3),
    ]))
    assert.equal(groups.length, 2)
    // g0 = 前置工具组（第一个 assistant 之前）：无步号
    assert.equal(groups[0].stepNo, null)
    // g1 = 第 1 步（回复 + glob）；最终回复（step 3）正文交给气泡、不独立成组
    assert.equal(groups[1].stepNo, 1)
  })

  it('多步轮：一次模型调用 = 一组「思考/输出 + 工具」，步号递增', () => {
    const mk = (step: number, text: string) =>
      ({ kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step, text, reasoning: '想想', hasToolCalls: true, interrupted: false, usage: null } as ChatNode)
    const groups = groupTurn(turnOf([
      mk(1, '先读配置'),
      tool('read', '{"path":"a.yml"}'),
      mk(2, '再扫描目录'),
      tool('glob', '{}'),
      mk(3, '最终解读'),
    ]))
    assert.equal(groups.length, 3)
    assert.deepEqual(groups.map((g) => g.stepNo), [1, 2, 3])
    assert.equal(tools(groups[0]).length, 1)
    assert.equal(tools(groups[1]).length, 1)
    assert.equal(tools(groups[2]).length, 0)
    // 每组组首都是 assistant 成员
    assert.ok(groups.every((g) => g.members[0].kind !== 'tool'))
  })

  it('纯思考步骤（无正文）也独立成组，不再并进上一步的工具组', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      reasoning('这一步只思考'),
      tool('read', '{"path":"b.ts"}'),
    ]))
    // 旧行为：reasoning 并进工具组 → 1 组；现在：思考开新组，后面的工具跟进来 → 2 组
    assert.equal(groups.length, 2)
    assert.equal(groups[0].members[0].kind, 'tool')
    assert.equal(groups[1].members[0].kind, 'reasoning')
    assert.equal(groups[1].toolCount, 1)
  })

  it('推理作为组内 reasoning 成员、后续工具跟入同组', () => {
    const groups = groupTurn(turnOf([
      reasoning('先看看文件结构'),
      tool('read', '{"path":"a.ts"}'),
    ]))
    assert.equal(groups.length, 1)
    assert.equal(groups[0].members[0].kind, 'reasoning')
    assert.equal(groups[0].toolCount, 1)
  })

  it('思考与正文兼有的中间步骤出两行：reasoning（深度思考）在前、reply（中间输出）在后', () => {
    // 2026-11-04 用户纠错回归：此前只 push reply、reasoning 被丢，渲染层又错取
    // reasoning 顶替正文 → 「中间输出」展开是思考、真实正文（红框表格）不显示。
    // 2026-11-07：最后一条 finalStep 是最终答复 → 正文交给气泡、不进过程组，
    // 组只有中间步骤 both 一个：reasoning（深度思考）在前、reply（中间输出）在后。
    const both = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 3, text: '以下是目录结构表格', reasoning: '先总结再列表格', hasToolCalls: false, interrupted: false, usage: null } as ChatNode
    const finalStep = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ + 1, at: 1001 + SEQ, turn: 1, step: 4, text: '解读完毕', reasoning: '', hasToolCalls: false, interrupted: false, usage: null } as ChatNode
    const groups = groupTurn(turnOf([both, finalStep]))
    assert.equal(groups.length, 1)
    const g1 = groups[0]
    assert.equal(g1.members.length, 2)
    assert.equal(g1.members[0].kind, 'reasoning')
    assert.equal(g1.members[1].kind, 'reply')
    assert.equal(g1.stepNo, 3)
    assert.equal((g1.members[1] as { node: { text: string } }).node.text, '以下是目录结构表格')
  })

  it('用户节点拆组但不进过程组', () => {
    const groups = groupTurn(turnOf([
      userNode('第一个问题'),
      tool('read', '{"path":"a.ts"}'),
      userNode('第二个问题'),
      tool('read', '{"path":"b.ts"}'),
    ]))
    assert.equal(groups.length, 2)
    assert.equal(groups[0].toolCount, 1)
    assert.equal(groups[1].toolCount, 1)
    assert.ok(groups.every((g) => !g.members.some((m) => m.kind === 'user' as never)))
  })

  it('无过程成员（仅用户消息）→ 空数组', () => {
    assert.equal(groupTurn(turnOf([userNode('问')])).length, 0)
  })

  it('纯回复（无工具）→ 只保留中间输出，最终答复交给气泡', () => {
    const groups = groupTurn(turnOf([userNode('问'), reply('中间输出'), reply('最终答案')]))
    assert.equal(groups.length, 1)
    assert.equal(groups[0].members[0].kind, 'reply')
    assert.equal((groups[0].members[0] as { node: { text: string } }).node.text, '中间输出')
    assert.equal(groups[0].toolCount, 0)
  })

  it('最终答复不进过程组（2026-11-07 定版：气泡已有全文，不重复）', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      reply('中间输出：找到相关代码'),
      tool('read', '{"path":"b.ts"}'),
      reply('最终答案：完成了'),
    ]))
    assert.equal(groups.length, 2)
    assert.equal(groups[0].members[0].kind, 'tool')
    assert.equal(groups[1].members[0].kind, 'reply')
    const replies = groups.flatMap((g) => g.members.filter((m) => m.kind === 'reply'))
    assert.equal(replies.length, 1)
    assert.equal((replies[0] as { node: { text: string } }).node.text, '中间输出：找到相关代码')
  })

  it('最终回复的 reasoning 仍独立成组（正文不重复）', () => {
    const final = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ + 1, at: 1000 + SEQ + 1, turn: 1, step: 2, text: '最终答案正文', reasoning: '先分析再作答', hasToolCalls: false, interrupted: false, usage: null } as ChatNode
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"a.ts"}'),
      final,
    ]))
    // 前置工具组 + 最终回复的 reasoning 独立成第 2 步组
    assert.equal(groups.length, 2)
    assert.equal(groups[0].members[0].kind, 'tool')
    assert.equal(groups[1].members[0].kind, 'reasoning')
    assert.equal(groups[1].stepNo, 2)
    assert.ok(groups.every((g) => !g.members.some((m) => m.kind === 'reply')))
    assert.equal((groups[1].members[0] as { node: { reasoning: string } }).node.reasoning, '先分析再作答')
  })

  it('纯文本轮（唯一节点是带 reasoning 的最终回复）→ 一组、仅 reasoning 成员', () => {
    const final = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ + 1, at: 1000 + SEQ + 1, turn: 1, step: 1, text: '直接作答正文', reasoning: '简短思考', hasToolCalls: false, interrupted: false, usage: null } as ChatNode
    const groups = groupTurn(turnOf([userNode('问'), final]))
    assert.equal(groups.length, 1)
    assert.equal(groups[0].members.length, 1)
    assert.equal(groups[0].members[0].kind, 'reasoning')
    assert.equal(groups[0].toolCount, 0)
  })

  it('最终回复无 reasoning → 完全不进过程组（正文只在气泡）', () => {
    const groups = groupTurn(turnOf([userNode('问'), reply('纯文本回复')]))
    assert.equal(groups.length, 0)
  })

  it('真源回归：中间输出保留、长最终答复交给气泡（用户实报「执行块里重复」）', () => {
    const mid = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 1, text: '让我先查看目录结构', reasoning: '先确认文件', hasToolCalls: true, interrupted: false, usage: null } as ChatNode
    const fin = { kind: 'assistant-step', key: `a:${nextSeq()}`, seq: SEQ + 1, at: 1001 + SEQ, turn: 1, step: 2, text: '答'.repeat(5197), reasoning: '整理答案', hasToolCalls: false, interrupted: false, usage: null } as ChatNode
    const groups = groupTurn(turnOf([userNode('解释代码'), mid, tool('glob', '{}'), fin]))
    const replies = groups.flatMap((g) => g.members.filter((m) => m.kind === 'reply'))
    assert.equal(replies.length, 1)
    assert.equal((replies[0] as { node: { text: string } }).node.text, '让我先查看目录结构')
    // 最终答复正文不进过程区，但两轮 reasoning 都保留
    assert.equal(groups.flatMap((g) => g.members.filter((m) => m.kind === 'reasoning')).length, 2)
  })

  it('最后一段仍带工具调用（中断轮）→ 不排除，中间输出全部留行', () => {
    const s = nextSeq()
    const mid = { kind: 'assistant-step', key: `a:${s}`, seq: s, at: 1000 + s, turn: 1, step: 1, text: '还在调用工具', reasoning: '', hasToolCalls: true, interrupted: false, usage: null } as ChatNode
    const groups = groupTurn(turnOf([userNode('问'), mid]))
    const replies = groups.flatMap((g) => g.members.filter((m) => m.kind === 'reply'))
    assert.equal(replies.length, 1)
    assert.equal((replies[0] as { node: { text: string } }).node.text, '还在调用工具')
  })
})

describe('摘要排序', () => {
  it('次数降序、同数按首现；只取前三', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{}'),
      tool('write', '{}'),
      tool('read', '{}'),
      tool('exec_command', '{}'),
      tool('read', '{}'),
      tool('write', '{}'),
      tool('web_search', '{}'),
      tool('write', '{}'),
    ]))
    // read 3、write 3、command 1、web 1 → 前三文案 = 读取 3 次、写入 3 次、命令 1 次
    assert.equal(summaryOf(groups[0]), '读取 3 次、写入 3 次、命令 1 次')
    // counts 全量（不止前三，供视图扩展），但已按次数降序
    assert.deepEqual(groups[0].counts.map((c) => c.category), ['read', 'write', 'command', 'web'])
  })
})

describe('实时标题', () => {
  it('含 running 工具 → 「正在读取 foo.ts」', () => {
    const groups = groupTurn(turnOf([
      tool('read', '{"path":"foo.ts"}', 'running'),
      tool('read', '{"path":"b.ts"}'),
    ]))
    assert.equal(groups[0].active, true)
    assert.equal(groups[0].liveTitle, '正在读取 foo.ts')
  })

  it('全部完成 → active=false、liveTitle=null', () => {
    const groups = groupTurn(turnOf([tool('read', '{"path":"a.ts"}')]))
    assert.equal(groups[0].active, false)
    assert.equal(groups[0].liveTitle, null)
  })
})

describe('参数人话摘要', () => {
  it('字段优先级：file_path 在 path 前', () => {
    assert.equal(summarizeToolArgs('{"path":"x","file_path":"/a/b.ts"}'), '/a/b.ts')
  })

  it('空白合并 + 首尾去白', () => {
    assert.equal(summarizeToolArgs('{"command":"  npm   test  "}'), 'npm test')
  })

  it('非 JSON raw 兜底：截断到 200 字', () => {
    const raw = 'x'.repeat(300)
    assert.equal(summarizeToolArgs(raw).length, 201)
  })

  it('无命中字段 → 空串', () => {
    assert.equal(summarizeToolArgs('{"foo":1,"bar":2}'), '')
  })

  it('对象值 JSON.stringify', () => {
    assert.equal(summarizeToolArgs('{"queries":["a","b"]}'), '["a","b"]')
  })
})

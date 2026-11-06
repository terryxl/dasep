/**
 * 执行块「异常 / 摘要兜底 / 文件目标 / 参数 diff」纯函数测试（2026-11-05 补齐）。
 *
 * 跑法：node --test tests/execution-block-errors.test.ts
 * 背景：ExecutionBlock 换成 DSH 行模型后，第一版漏掉了既有 ToolCard 的异常口径
 * （resultCode/resultReason、HITL 待审批、中断说明）与「每一行都有摘要」的兜底，
 * 以及工具行目标路径打开右侧分屏的能力。此文件守护这些不变量。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildRowModel,
  failureDetailOf,
  approvalTicketOf,
  fileTargetOf,
  diffFromArgs,
  looksLikeDiff,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/row-model.ts'
import type {
  ProcessMember,
} from '../dasep-component/src/chat-view/components/chat/projection/processGroups.ts'
import type {
  ToolCallNode,
  AssistantStepNode,
} from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

let SEQ = 500
function tool(
  name: string,
  argsRaw: string,
  phase: ToolCallNode['phase'] = 'done',
  over: Partial<ToolCallNode> = {},
): ToolCallNode {
  SEQ += 1
  return {
    kind: 'tool-call', key: `tc:${SEQ}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 1,
    callId: `c-${SEQ}`, name, argsRaw, phase, resultText: '', resultAt: null,
    resultIsError: false, resultCode: null, resultReason: null, ...over,
  }
}

function reasoning(text: string): Extract<ProcessMember, { kind: 'reasoning' }> {
  const node: AssistantStepNode = {
    kind: 'assistant-step', key: 'a:1', seq: 1, at: 1000, turn: 1, step: 1,
    text: '', reasoning: text, hasToolCalls: false, interrupted: false, usage: null,
  }
  return { kind: 'reasoning', node }
}

/* ── 1. 异常口径：失败 / 中断 / 审批挂起 ── */

describe('异常态行模型', () => {
  it('失败行：即使结果为空，也要给出 code + reason，且标记需要展开', () => {
    const t = tool('bash', JSON.stringify({ command: 'false' }), 'error', {
      resultCode: 'E_PERM', resultReason: 'permission denied', resultIsError: true,
    })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.state, 'error')
    assert.equal(row.stateLabel, '失败')
    assert.equal(row.needsAttention, true)
    assert.equal(row.bodies.some((b) => b.kind === 'error' && b.text.includes('E_PERM')), true)
    assert.match(row.bodies.find((b) => b.label === '错误')?.text ?? '', /permission denied/)
  })

  it('失败行：摘要按 DSH errorSummary 取结果首行（错误原因），展开体标红', () => {
    const t = tool('bash', JSON.stringify({ command: 'pnpm build' }), 'error', {
      resultText: 'Error: tsc failed', resultIsError: true,
    })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.summary, 'Error: tsc failed')
    const out = row.bodies.find((b) => b.label === '错误输出')
    assert.equal(out?.text, 'Error: tsc failed')
    assert.equal(out?.tone, 'error')
  })

  it('失败且完全没有错误详情：兜底文案，不留空白展开区', () => {
    const t = tool('bash', '{}', 'error', { resultIsError: true })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.match(row.bodies.find((b) => b.label === '错误')?.text ?? '', /工具执行失败/)
    assert.ok(row.summary.length > 0)
  })

  it('中断行：明确写出「本轮中断，未收到工具结果」，不是永远转圈', () => {
    const t = tool('read', JSON.stringify({ path: 'a.ts' }), 'interrupted')
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.stateLabel, '已中断')
    assert.equal(row.needsAttention, true)
    assert.equal(row.bodies.find((b) => b.label === '状态')?.text, '本轮中断，未收到工具结果')
  })

  it('HITL 审批挂起：phase=error 但显示「待审批」+ 单号，不套红色失败', () => {
    const text = '已提交人工审核（单号 AP-20261105-1234）请等待审批'
    const t = tool('write', JSON.stringify({ path: 'a.ts' }), 'error', {
      resultText: text, resultCode: 'approve', resultIsError: true,
    })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.approval, 'AP-20261105-1234')
    assert.equal(row.stateLabel, '待审批')
    assert.equal(row.bodies.some((b) => b.tone === 'error'), false)
    assert.equal(row.bodies.some((b) => b.kind === 'error'), false)
  })

  it('运行中：无结果也不空白，显示等待语义', () => {
    const row = buildRowModel({ kind: 'tool', tool: tool('read', '{}', 'running') }, true)
    assert.equal(row.state, 'running')
    assert.equal(row.summary, '等待工具返回…')
    assert.equal(row.running, true)
  })
})

describe('failureDetailOf / approvalTicketOf', () => {
  it('错误详情优先 code · reason，其次结果文本，最后兜底', () => {
    assert.equal(
      failureDetailOf(tool('bash', '{}', 'error', { resultCode: 'E_X', resultReason: 'boom' })),
      'E_X · boom',
    )
    assert.equal(
      failureDetailOf(tool('bash', '{}', 'error', { resultText: '[dasep:tool-not-found] 工具不可用' })),
      '工具不可用',
    )
    assert.match(failureDetailOf(tool('bash', '{}', 'error')), /工具执行失败/)
  })
  it('中断与正常态分开', () => {
    assert.equal(failureDetailOf(tool('read', '{}', 'interrupted')), '本轮中断，未收到工具结果')
    assert.equal(failureDetailOf(tool('read', '{}', 'done')), '')
  })
  it('审批单号识别（与 ToolCard#parseApprovalHold 同正则）', () => {
    assert.equal(approvalTicketOf('已提交人工审核（单号 AP-20261105-1234）'), 'AP-20261105-1234')
    assert.equal(approvalTicketOf('普通失败'), null)
    assert.equal(approvalTicketOf(''), null)
  })
})

/* ── 2. 每一行都有摘要 ── */

describe('摘要兜底', () => {
  it('空参数的已完成工具回退到工具名，参数段写「(无参数)」', () => {
    const row = buildRowModel({ kind: 'tool', tool: tool('some_unknown_tool', '{}') }, false)
    assert.equal(row.summary, 'some_unknown_tool')
    assert.equal(row.bodies.find((b) => b.label === '参数')?.text, '(无参数)')
  })
  it('空思考内容也有摘要', () => {
    assert.equal(buildRowModel(reasoning(''), false).summary, '思考中…')
    assert.equal(buildRowModel(reasoning(''), true).summary, '正在生成思考…')
  })
  it('中间输出也有动词与首行摘要', () => {
    const node: AssistantStepNode = {
      kind: 'assistant-step', key: 'a:9', seq: 9, at: 1000, turn: 1, step: 1,
      text: '| a | b |\n|---|---|', reasoning: '', hasToolCalls: true, interrupted: false, usage: null,
    }
    const row = buildRowModel({ kind: 'reply', node }, false)
    assert.equal(row.verb, '中间输出')
    assert.equal(row.summary, '| a | b |')
  })
  it('工具行全部满足「摘要非空」', () => {
    const cases = [
      tool('read', ''), tool('write', '{}'), tool('bash', ''),
      tool('glob', '{"pattern":null}'), tool('web_fetch', '{"url":""}', 'error'),
    ]
    for (const t of cases) {
      const row = buildRowModel({ kind: 'tool', tool: t }, false)
      assert.ok(row.summary.length > 0, `${t.name}/${t.phase} 摘要不能为空`)
    }
  })
})

/* ── 3. 文件目标（右侧分屏打开） ── */

describe('fileTargetOf', () => {
  it('按字段优先级取路径并带出行号', () => {
    assert.deepEqual(fileTargetOf(JSON.stringify({ file_path: 'src/a.ts', line: 24 })), { path: 'src/a.ts', line: 24 })
    assert.deepEqual(fileTargetOf(JSON.stringify({ path: 'src/a.ts#L12' })), { path: 'src/a.ts', line: 12 })
    assert.deepEqual(fileTargetOf(JSON.stringify({ path: 'src/a.ts:12:3' })), { path: 'src/a.ts', line: 12 })
    assert.deepEqual(fileTargetOf(JSON.stringify({ path: 'src/a.ts' })), { path: 'src/a.ts', line: null })
  })
  it('http/data 链接不是本地文件；没有路径字段返回 null', () => {
    assert.equal(fileTargetOf(JSON.stringify({ url: 'https://example.com' })), null)
    assert.equal(fileTargetOf(JSON.stringify({ path: 'https://example.com/a.ts' })), null)
    assert.equal(fileTargetOf('{"command":"pwd"}'), null)
  })
  it('文件类工具行带 filePath，命令类不带', () => {
    const read = buildRowModel({ kind: 'tool', tool: tool('read', '{"file_path":"src/a.ts","line":7}') }, false)
    assert.equal(read.filePath, 'src/a.ts')
    assert.equal(read.fileLine, 7)
    const cmd = buildRowModel({ kind: 'tool', tool: tool('bash', '{"path":"/tmp","command":"ls"}') }, false)
    assert.equal(cmd.filePath, null)
  })
})

/* ── 4. 参数里的 patch 也要能渲染 diff ── */

describe('diffFromArgs', () => {
  const patch = '--- a/a.ts\n+++ b/a.ts\n+new\n-old\n'
  it('从 patch / diff 字段取 unified diff', () => {
    assert.equal(looksLikeDiff(patch), true)
    assert.equal(diffFromArgs(JSON.stringify({ path: 'a.ts', patch })), patch)
    assert.equal(diffFromArgs(JSON.stringify({ path: 'a.ts' })), '')
  })
  it('结果不是 diff 时，行尾统计与展开段仍来自参数 patch', () => {
    const row = buildRowModel({
      kind: 'tool',
      tool: tool('edit', JSON.stringify({ path: 'a.ts', patch }), 'done', { resultText: 'ok' }),
    }, false)
    assert.match(row.suffix, /\+1 -1/)
    assert.equal(row.bodies.some((b) => b.kind === 'diff' && b.label === '改动'), true)
  })
})

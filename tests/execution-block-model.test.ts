/**
 * 执行块「当前活动 / 行模型」纯函数测试（2026-11-05）。
 *
 * 跑法：node --test tests/execution-block-model.test.ts
 * 零测试依赖；被测模块仅 import 同包纯函数（processGroups 零 runtime import）。
 *
 * 覆盖重点（对齐 DSH 最新桌面版执行块语义）：
 *   1. 工具名 → 活动类别（commands / read / search / write / edit / webSearch / tools）
 *   2. 头行动态活动：完成态 null；执行中取最新 running 工具的命令摘要；
 *      无 running 回退最新思考段落；空档「准备上下文」
 *   3. 流式半截 JSON 参数的字段前缀，160 字素截断
 *   4. 折叠行摘要：思考首行 / 命令首行 / 写入编辑的 KB + ±diff
 *   5. 命令展开 = 输入 + 输出两段；diff 着色段；中间输出直显
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  activityOf,
  liveActivityOf,
  liveToolDetail,
  liveReasoningDetail,
  normalizeDetail,
  doneActivityTitle,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/activity.ts'
import {
  buildRowModel,
  firstLine,
  latestCompletedParagraphFirstLine,
  diffTotals,
  contentKilobytes,
  looksLikeDiff,
  verbOf,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/row-model.ts'
import type {
  ProcessGroup,
  ProcessMember,
} from '../dasep-component/src/chat-view/components/chat/projection/processGroups.ts'
import type {
  ToolCallNode,
  AssistantStepNode,
} from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

/* ── 构造助手 ── */

let SEQ = 100
function tool(
  name: string,
  argsRaw: string,
  phase: ToolCallNode['phase'] = 'done',
  over: Partial<ToolCallNode> = {},
): ToolCallNode {
  SEQ += 1
  return {
    kind: 'tool-call',
    key: `tc:${SEQ}`,
    seq: SEQ,
    at: 1000 + SEQ,
    turn: 1,
    step: 1,
    callId: `c-${SEQ}`,
    name,
    argsRaw,
    phase,
    resultText: '',
    resultAt: null,
    resultIsError: false,
    resultCode: null,
    resultReason: null,
    ...over,
  }
}

function reasoning(text: string, seq = 900): Extract<ProcessMember, { kind: 'reasoning' }> {
  const node: AssistantStepNode = {
    kind: 'assistant-step',
    key: `a:${seq}`,
    seq,
    at: 1000 + seq,
    turn: 1,
    step: 1,
    text: '',
    reasoning: text,
    hasToolCalls: false,
    interrupted: false,
    usage: null,
  }
  return { kind: 'reasoning', node }
}

function group(...members: ProcessMember[]): ProcessGroup {
  return {
    key: 'g1',
    members,
    stepNo: 1,
    summary: '',
    counts: [],
    toolCount: members.filter((m) => m.kind === 'tool').length,
    active: members.some((m) => m.kind === 'tool' && m.tool.phase === 'running'),
    liveTitle: null,
  }
}

/* ── 1. 活动类别 ── */

describe('activityOf', () => {
  it('按 DSH process-activity.ts 的类别映射', () => {
    assert.equal(activityOf('read'), 'read')
    assert.equal(activityOf('read_image'), 'readImage')
    assert.equal(activityOf('grep'), 'search')
    assert.equal(activityOf('glob'), 'search')
    assert.equal(activityOf('write'), 'write')
    assert.equal(activityOf('edit'), 'edit')
    assert.equal(activityOf('apply_patch'), 'edit')
    assert.equal(activityOf('bash'), 'commands')
    assert.equal(activityOf('exec_command'), 'commands')
    assert.equal(activityOf('terminal_run'), 'commands')
    assert.equal(activityOf('run_code'), 'code')
    assert.equal(activityOf('web_search'), 'webSearch')
    assert.equal(activityOf('web_fetch'), 'webFetch')
    assert.equal(activityOf('subagent_review'), 'subagents')
    assert.equal(activityOf('todo_write'), 'plan')
    assert.equal(activityOf('ask_user_question'), 'questions')
    assert.equal(activityOf('some_unknown_tool'), 'tools')
  })

  it('动词与 DSH tool.title.* 一致', () => {
    assert.equal(verbOf('bash', 'commands'), '运行命令')
    assert.equal(verbOf('read', 'read'), '读取')
    assert.equal(verbOf('write', 'write'), '写入')
    assert.equal(verbOf('grep', 'search'), '搜索文件内容')
    assert.equal(verbOf('glob', 'search'), '查找文件')
  })
})

/* ── 2. 头行动态活动 ── */

describe('liveActivityOf', () => {
  it('完成态返回 null → 头行保持「思考执行 · 共用时 … · 共消耗」', () => {
    const groups = [group({ kind: 'tool', tool: tool('bash', JSON.stringify({ command: 'pwd' })) })]
    assert.equal(liveActivityOf(groups, false), null)
  })

  it('执行中：取最新 running 工具的命令作为头行 detail', () => {
    const groups = [group({
      kind: 'tool',
      tool: tool('read', JSON.stringify({ path: 'a.ts' }), 'done'),
    }, {
      kind: 'tool',
      tool: tool('bash', JSON.stringify({ command: 'Inspect app and DSH process relationships' }), 'running'),
    })]
    const live = liveActivityOf(groups, true)
    assert.equal(live?.label, '正在运行命令')
    assert.equal(live?.detail, 'Inspect app and DSH process relationships')
    assert.equal(live?.preparing, false)
  })

  it('多个 running 取 at 最大的那个（DSH runningTime 语义）', () => {
    const older = tool('bash', JSON.stringify({ command: 'first' }), 'running')
    const newer = tool('read', JSON.stringify({ path: 'latest.ts' }), 'running', { at: 99999 })
    const live = liveActivityOf([group({ kind: 'tool', tool: older }, { kind: 'tool', tool: newer })], true)
    assert.equal(live?.label, '正在读取文件')
    assert.equal(live?.detail, 'latest.ts')
  })

  it('参数还没到 → preparing 文案（准备运行命令）', () => {
    const live = liveActivityOf([group({ kind: 'tool', tool: tool('bash', '', 'running') })], true)
    assert.equal(live?.label, '准备运行命令')
    assert.equal(live?.detail, '')
    assert.equal(live?.preparing, true)
  })

  it('无 running 工具 → 回退到最新思考段落', () => {
    const groups = [
      group({ kind: 'tool', tool: tool('read', JSON.stringify({ path: 'a.ts' })) }),
      group(reasoning('First paragraph line\nsecond line\n\nBuilt. Now run experiments with unique marker URLs.\nThen check history.')),
    ]
    const live = liveActivityOf(groups, true)
    assert.equal(live?.label, '正在分析请求')
    assert.equal(live?.detail, 'Built. Now run experiments with unique marker URLs. Then check history.')
  })

  it('空档 → 准备上下文', () => {
    const live = liveActivityOf([], true)
    assert.equal(live?.label, '准备上下文')
    assert.equal(live?.detail, '')
  })

  it('已完成过程摘要取前三类别', () => {
    const groups = [group(
      { kind: 'tool', tool: tool('bash', '{}') },
      { kind: 'tool', tool: tool('bash', '{}') },
      { kind: 'tool', tool: tool('read', '{}') },
    )]
    assert.equal(doneActivityTitle(groups), '执行了命令，已读取文件')
  })
})

/* ── 3. 详情提取 / 截断 ── */

describe('liveToolDetail / normalizeDetail', () => {
  it('完整 JSON 按字段优先级取 command', () => {
    assert.equal(
      liveToolDetail(JSON.stringify({ cwd: '.', command: 'pnpm build', timeout: 30 })),
      'pnpm build',
    )
  })

  it('流式半截 JSON 也能取到命令前缀', () => {
    assert.equal(liveToolDetail('{"command":"Check logger crea'), 'Check logger crea')
  })

  it('去粗体标记 + 空白折叠 + 160 字素截断', () => {
    assert.equal(normalizeDetail('**Important:**  child(scope)\n  next'), 'Important: child(scope) next')
    const long = normalizeDetail('x'.repeat(300))
    assert.equal(Array.from(long).length, 160)
    assert.ok(long.endsWith('…'))
  })

  it('思考段落回退取最后一个非空段', () => {
    const groups = [group(reasoning('old thought\n\n\nlatest thought here'))]
    assert.equal(liveReasoningDetail(groups), 'latest thought here')
  })

  it('当前流式思考优先于已落库的历史段落（表头不显示上一次的）', () => {
    // 2026-11-06 真机反馈：旧判据「投影里有任意 reasoning 就不叠加流式思考」，
    // 第一轮思考落库后头行永远停在上一段。这里把流式成员放在前面、历史成员放最后，
    // 验证活动判据取的是「这一次」而不是数组尾部那段旧的。
    const live = reasoning('current step thinking', 998)
    const liveMember: ProcessMember = {
      kind: 'reasoning',
      node: { ...live.node, key: 'stream-reasoning' },
    }
    const groups = [group(liveMember, reasoning('old thought from last step', 999))]
    assert.equal(liveReasoningDetail(groups), 'current step thinking')
    assert.equal(liveActivityOf(groups, true)?.detail, 'current step thinking')
  })
})

/* ── 4. 行模型：折叠摘要 + 展开分段 ── */

describe('buildRowModel', () => {
  it('思考行：折叠显示首行、去粗体；展开是完整 Markdown', () => {
    const row = buildRowModel(reasoning('**SHELLEXECUTEINFO** is gated behind Win32_System_Registry\nsecond line'), false)
    assert.equal(row.variant, 'thinking')
    assert.equal(row.verb, '思考')
    assert.equal(row.summary, 'SHELLEXECUTEINFO is gated behind Win32_System_Registry')
    assert.equal(row.bodies[0]?.kind, 'markdown')
    assert.match(row.bodies[0]?.text ?? '', /second line/)
  })

  it('流式思考：折叠显示最新完成段落的首行', () => {
    const text = 'first paragraph\n\nsecond paragraph first line\nstill streaming half sentence'
    // DSH ReasoningRow：段落首行一旦完整就推进预览，所以取最后一段的首行。
    assert.equal(latestCompletedParagraphFirstLine(text), 'second paragraph first line')
    assert.equal(firstLine(text), 'first paragraph')
    const row = buildRowModel(reasoning(text, 901), true)
    assert.equal(row.state, 'running')
    assert.equal(row.summary, 'second paragraph first line')
  })

  it('命令行：折叠显示命令摘要，展开 = 输入 + 输出两段', () => {
    const t = tool('bash', JSON.stringify({ command: 'pnpm build\npnpm test' }), 'done', {
      resultText: '> build ok\nDone in 2s',
    })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.verb, '运行命令')
    assert.equal(row.summary, 'pnpm build')
    assert.equal(row.state, 'done')
    assert.deepEqual(row.bodies.map((b) => b.label), ['输入', '输出'])
    assert.match(row.bodies[0]?.text ?? '', /pnpm test/)
    assert.equal(row.bodies[1]?.text, '> build ok\nDone in 2s')
    assert.match(row.copyText, /pnpm build/)
  })

  it('写入/编辑：折叠行尾带 KB 与 +N -M，展开是 diff 段', () => {
    const diffText = ['--- a/Cargo.toml', '+++ b/Cargo.toml', '+[features]', '+default = []', '-old = true', ' context'].join('\n')
    const t = tool('write', JSON.stringify({ path: 'Cargo.toml', content: 'x'.repeat(2048) }), 'done', {
      resultText: diffText,
    })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.verb, '写入')
    assert.equal(row.summary, 'Cargo.toml')
    assert.match(row.suffix, /2KB/)
    assert.match(row.suffix, /\+2 -1/)
    assert.equal(row.bodies.some((b) => b.kind === 'diff'), true)
  })

  it('运行中工具：状态 running、等待态由展示层补、参数段仍可见', () => {
    const t = tool('read', JSON.stringify({ path: 'src/a.ts' }), 'running')
    const row = buildRowModel({ kind: 'tool', tool: t }, true)
    assert.equal(row.state, 'running')
    assert.equal(row.running, true)
    assert.equal(row.summary, 'src/a.ts')
    assert.equal(row.bodies.length, 1)
  })

  it('失败 / 中断状态映射', () => {
    assert.equal(buildRowModel({ kind: 'tool', tool: tool('bash', '{}', 'error') }, false).state, 'error')
    assert.equal(buildRowModel({ kind: 'tool', tool: tool('bash', '{}', 'interrupted') }, false).state, 'interrupted')
  })

  it('中间输出：直显 Markdown（不生成折叠行）', () => {
    const node: AssistantStepNode = {
      kind: 'assistant-step', key: 'a:1', seq: 1, at: 1000, turn: 1, step: 1,
      text: '| a | b |\n|---|---|', reasoning: '', hasToolCalls: true, interrupted: false, usage: null,
    }
    const row = buildRowModel({ kind: 'reply', node }, false)
    assert.equal(row.variant, 'reply')
    assert.equal(row.verb, '中间输出')
    assert.equal(row.summary, '| a | b |')
    assert.equal(row.bodies[0]?.kind, 'markdown')
  })

  it('结果文本里的内部哨兵不泄漏给用户', () => {
    const t = tool('read', '{}', 'done', { resultText: '[dasep:tool-not-found] 工具不可用' })
    const row = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(row.bodies.find((b) => b.label === '结果')?.text, '工具不可用')
  })
})

/* ── 5. 纯工具函数 ── */

describe('diff / 体积 / 首行', () => {
  it('diff 统计忽略 --- +++ 头', () => {
    assert.deepEqual(diffTotals('--- a\n+++ b\n+add\n+add2\n-del\n ctx'), { added: 2, removed: 1 })
  })

  it('looksLikeDiff 认 +++ 头与 +/- 行占比', () => {
    assert.equal(looksLikeDiff('--- a\n+++ b\n+a\n-b'), true)
    assert.equal(looksLikeDiff('just plain output\nsecond line'), false)
  })

  it('写入内容按 KB 计，没有内容字段返回 null', () => {
    assert.equal(contentKilobytes(JSON.stringify({ content: 'x'.repeat(1025) })), 2)
    assert.equal(contentKilobytes(JSON.stringify({ path: 'a.ts' })), null)
  })
})

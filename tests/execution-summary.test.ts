/**
 * 执行块「折叠行摘要」纯函数测试（2026-11-05 第二轮）。
 *
 * 跑法：node --test tests/execution-summary.test.ts
 * 背景：第一轮只搬了「展开后的展示块」，折叠行摘要仍是投影层通用的
 * `summarizeToolArgs`。这份测试守护按 DSH `toolRowModel` + `ToolRow.tsx:225-234`
 * 重算后的摘要语义，以及真机反馈的几条硬要求。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  collapsedSummaryOf, patchSummaryOf, planProgressOf, exitBadgeOf, searchTailOf,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/summary.ts'
import {
  buildRowModel, firstNonEmptyLine,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/row-model.ts'
import {
  liveToolDetail,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/activity.ts'
import {
  blockModelOf,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/blocks/block-model.ts'
import type {
  ProcessMember,
} from '../dasep-component/src/chat-view/components/chat/projection/processGroups.ts'
import type {
  ToolCallNode, AssistantStepNode,
} from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

let SEQ = 900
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

function row(name: string, argsRaw: string, phase: ToolCallNode['phase'] = 'done', over: Partial<ToolCallNode> = {}) {
  return buildRowModel({ kind: 'tool', tool: tool(name, argsRaw, phase, over) }, false)
}

function reasoning(text: string): Extract<ProcessMember, { kind: 'reasoning' }> {
  const node: AssistantStepNode = {
    kind: 'assistant-step', key: 'a:1', seq: 1, at: 1000, turn: 1, step: 1,
    text: '', reasoning: text, hasToolCalls: false, interrupted: false, usage: null,
  }
  return { kind: 'reasoning', node }
}

/* ── 1. 命令必须放上（真机反馈） ── */

describe('命令原文优先于人话 description', () => {
  const args = JSON.stringify({
    command: 'pnpm build --filter desktop',
    description: 'Build standalone ShellExecute probe',
  })

  it('折叠行摘要取命令原文，不取 description', () => {
    assert.equal(row('bash', args).summary, 'pnpm build --filter desktop')
  })

  it('头行「正在运行命令 · …」也取命令原文', () => {
    assert.equal(liveToolDetail(args, 'commands'), 'pnpm build --filter desktop')
  })

  it('半截 JSON（流式）也能取到命令前缀', () => {
    assert.equal(liveToolDetail('{"command":"pnpm bu', 'commands'), 'pnpm bu')
  })

  it('没有 command 字段时才回退 description', () => {
    const t = tool('bash', JSON.stringify({ description: '启动应用并验证' }))
    assert.equal(collapsedSummaryOf(t, 'commands', blockModelOf(t), null), '启动应用并验证')
  })
})

/* ── 2. DSH 失败态摘要 / 退出码胶囊 ── */

describe('DSH ToolRow 失败态与退出码胶囊', () => {
  it('失败行摘要 = 结果首行（错误原因），不是参数', () => {
    const r = row('bash', JSON.stringify({ command: 'pnpm build' }), 'error', {
      resultText: 'Error: tsc failed\nat line 12', resultIsError: true,
    })
    assert.equal(r.summary, 'Error: tsc failed')
  })

  it('结果为空但有 resultCode / resultReason → 摘要用 code · reason', () => {
    const r = row('bash', '{}', 'error', {
      resultCode: 'E_PERM', resultReason: 'permission denied', resultIsError: true,
    })
    assert.equal(r.summary, 'E_PERM · permission denied')
  })

  it('审批挂起不是失败，摘要保留参数', () => {
    const r = row('write', JSON.stringify({ path: 'a.ts' }), 'error', {
      resultText: '已提交人工审核（单号 AP-20261105-1234）请等待审批',
      resultCode: 'approve', resultIsError: true,
    })
    assert.equal(r.stateLabel, '待审批')
    assert.equal(r.summary, 'a.ts')
  })

  it('[exit code: 0] 不显示胶囊', () => {
    const t = tool('bash', JSON.stringify({ command: 'echo ok' }), 'done', {
      resultText: 'ok\n[exit code: 0]',
    })
    assert.equal(exitBadgeOf(blockModelOf(t)), null)
  })

  it('[exit code: 1] 有胶囊，且失败摘要仍保留命令描述', () => {
    const t = tool('bash', JSON.stringify({ command: 'false' }), 'done', {
      resultText: 'failed\n[exit code: 1]',
    })
    const r = buildRowModel({ kind: 'tool', tool: t }, false)
    assert.equal(exitBadgeOf(blockModelOf(t)), '退出码 1')
    assert.equal(r.exitLabel, '退出码 1')
    assert.equal(r.summary, 'false')
  })

  it('settledWithCue：失败 / 中断时隐藏 KB 与 +N -M', () => {
    const patch = '--- a/a.ts\n+++ b/a.ts\n+new\n-old\n'
    const ok = row('edit', JSON.stringify({ path: 'a.ts', content: 'x', patch }), 'done')
    assert.match(ok.suffix, /\+1 -1/)
    const failed = row('edit', JSON.stringify({ path: 'a.ts', content: 'x', patch }), 'error', {
      resultText: 'boom', resultIsError: true,
    })
    assert.equal(failed.suffix, '')
    assert.equal(row('edit', JSON.stringify({ path: 'a.ts' }), 'interrupted').suffix, '')
  })
})

/* ── 3. 各类工具行的语义化摘要 ── */

describe('语义化摘要', () => {
  it('文件类优先 file_path，description 不抢', () => {
    const r = row('write', JSON.stringify({
      file_path: 'Cargo.toml', description: '更新依赖', content: 'x',
    }))
    assert.equal(r.summary, 'Cargo.toml')
  })

  it('查找文件（glob）把实际参数放上，不留空摘要', () => {
    assert.equal(row('glob', JSON.stringify({ pattern: '**/*.tsx' })).summary, '**/*.tsx')
    assert.equal(row('grep', JSON.stringify({ pattern: 'TODO', path: 'src' })).summary, 'TODO')
    assert.equal(row('glob', JSON.stringify({ command: 'dir /s *.rs' })).summary, 'dir /s *.rs')
  })

  /* 2026-11-06 真机反馈：多少个文件 + 第一个文件要直接跟在 glob 通配串后面。 */
  it('折叠行：pattern 后接「N 个路径 · 第一个文件」，状态行不算文件', () => {
    const paths = [
      '执行成功！',
      'src/chat/a.tsx',
      'src/chat/b.tsx',
      'Showing 100 of 15034 paths.',
      'Full sorted result stored at /tmp/x',
      'to search within it',
    ]
    const block = {
      kind: 'search', shape: 'paths', files: [], paths, recovery: null,
    } as const
    // 状态行既不计数、也不当「第一个文件」（展开体 block-model 用同一份判据过滤）。
    assert.equal(searchTailOf(block), '2 个路径 · src/chat/a.tsx')
    const t = tool('glob', JSON.stringify({ pattern: '**/*.tsx' }))
    assert.equal(collapsedSummaryOf(t, 'search', block, null),
      '**/*.tsx · 2 个路径 · src/chat/a.tsx')
  })

  it('grep 折叠行给「N 个文件 · M 处命中 · 首个文件」；失败/中断不带概览', () => {
    const block = {
      kind: 'search', shape: 'matches',
      files: [
        { path: 'src/a.ts', matches: [{ line: 3, text: 'TODO' }, { line: 9, text: 'TODO' }] },
        { path: 'src/b.ts', matches: [{ line: 1, text: 'TODO' }] },
      ],
      paths: [], recovery: null,
    } as const
    assert.equal(searchTailOf(block), '2 个文件 · 3 处命中 · src/a.ts')
    const args = JSON.stringify({ pattern: 'TODO' })
    assert.equal(collapsedSummaryOf(tool('grep', args), 'search', block, null),
      'TODO · 2 个文件 · 3 处命中 · src/a.ts')
    assert.equal(
      collapsedSummaryOf(tool('grep', args, 'error', { resultText: 'boom' }), 'search', block, null),
      'boom',
    )
    assert.equal(
      collapsedSummaryOf(tool('grep', args, 'interrupted'), 'search', block, null),
      '本轮中断，未收到工具结果',
    )
    assert.equal(searchTailOf(undefined), '')
  })

  it('row-model 真正把结果概览带上折叠行（无结果时不加尾巴）', () => {
    const r = row('glob', JSON.stringify({ pattern: '**/*.tsx' }), 'done', {
      resultText: 'src/chat/a.tsx\nsrc/chat/b.tsx\n',
    })
    assert.equal(r.summary, '**/*.tsx · 2 个路径 · src/chat/a.tsx')
    assert.equal(row('glob', JSON.stringify({ pattern: '**/*.tsx' })).summary, '**/*.tsx')
  })

  it('web_fetch 给 URL，web_search 给关键词', () => {
    assert.equal(row('web_fetch', JSON.stringify({ url: 'https://example.com/a' })).summary, 'https://example.com/a')
    assert.equal(row('web_search', JSON.stringify({ query: 'dasep 执行块' })).summary, 'dasep 执行块')
  })

  it('通用工具摘要带工具名（DSH tool.title.generic）', () => {
    const r = row('some_unknown_tool', JSON.stringify({ action: 'sync' }))
    assert.equal(r.summary, 'some_unknown_tool · sync')
  })

  it('apply_patch 的补丁头文件列表 / move 箭头', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-old',
      '+new',
      '*** Add File: src/b.ts',
      '*** End Patch',
    ].join('\n')
    assert.equal(patchSummaryOf(JSON.stringify({ input: patch })), 'src/a.ts, src/b.ts')
    const move = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '*** Move to: src/c.ts',
      '*** End Patch',
    ].join('\n')
    assert.equal(patchSummaryOf(JSON.stringify({ input: move })), 'src/a.ts → src/c.ts')
    const r = row('apply_patch', JSON.stringify({ input: patch }))
    assert.equal(r.summary, 'src/a.ts, src/b.ts')
  })

  it('todo 进度摘要 + 并行任务 +N 后缀', () => {
    const todos = [
      { content: '写展示块', status: 'completed' },
      { content: '写单测', status: 'in_progress' },
      { content: '跑构建', status: 'in_progress' },
    ]
    const plan = planProgressOf(JSON.stringify({ todos }))
    assert.equal(plan?.text, '1/3 已完成 · 写单测')
    assert.equal(plan?.extra, 1)
    const r = row('todo_write', JSON.stringify({ todos }))
    assert.equal(r.summary, '1/3 已完成 · 写单测')
    assert.match(r.suffix, /\+1/)
  })

  it('提问行给状态语义而不是参数 JSON', () => {
    const q = JSON.stringify({ questions: [{ question: '继续吗？', options: ['是', '否'] }] })
    assert.equal(row('ask_user_question', q, 'running').summary, '等待回答')
    assert.equal(row('ask_user_question', q, 'interrupted').summary, '已中断')
  })
})

/* ── 4. 思考行：永不空白、展开不带「思考」段标题 ── */

describe('思考行摘要', () => {
  it('空思考不显示「（无思考内容）」，退回一行可读文字', () => {
    const r = buildRowModel(reasoning(''), false)
    assert.equal(r.summary, '思考中…')
    assert.ok(!r.summary.includes('无思考内容'))
    assert.equal(r.bodies[0]?.label, '')
    assert.equal(r.bodies[0]?.text, '思考中…')
  })

  it('首行是空行时截第一行非空文字', () => {
    assert.equal(firstNonEmptyLine('\n\n  **重要结论**：继续\n后续'), '**重要结论**：继续')
    const r = buildRowModel(reasoning('\n\n重要结论：继续\n后续'), false)
    assert.equal(r.summary, '重要结论：继续')
  })

  it('流式期间不显示空态', () => {
    const r = buildRowModel(reasoning(''), true)
    assert.equal(r.summary, '正在生成思考…')
  })
})

/* ── 5. Windows 盘符绝对路径（真机反馈：D 盘路径打不开 / 撑破行宽） ── */

describe('Windows 盘符绝对路径', () => {
  it('完整路径交给分屏，尾部行号与包裹引号被剥掉', () => {
    const r = row('read', JSON.stringify({ path: '"D:\\work\\src\\main.rs:12"' }))
    assert.equal(r.filePath, 'D:\\work\\src\\main.rs')
    assert.equal(r.fileLine, 12)
  })

  it('摘要显示短路径：保留盘符与反斜杠，压掉中间层级', () => {
    const r = row('write', JSON.stringify({ path: 'D:\\work\\a\\b\\c\\main.rs', content: 'x' }))
    assert.equal(r.summary, 'D:\\…\\c\\main.rs')
  })

  it('C:\\Users 家目录缩成 ~', () => {
    const r = row('read', JSON.stringify({ path: 'C:\\Users\\Administrator\\Documents\\a.md' }))
    assert.match(r.summary, /^~/)
    assert.equal(r.filePath, 'C:\\Users\\Administrator\\Documents\\a.md')
  })

  it('http / data 链接不当本地文件', () => {
    assert.equal(row('web_fetch', JSON.stringify({ url: 'https://x.com/a' })).filePath, null)
    assert.equal(row('read', JSON.stringify({ path: 'data:image/png;base64,AAA' })).filePath, null)
  })

  it('UNC 路径保留双反斜杠开头', () => {
    const r = row('read', JSON.stringify({ path: '\\\\server\\share\\a.rs' }))
    assert.equal(r.filePath, '\\\\server\\share\\a.rs')
  })

  it('语言标签移到折叠行标题（diff 的 rust）', () => {
    const r = row('edit', JSON.stringify({ path: 'src/main.rs', patch: '--- a/x\n+++ b/x\n+new\n-old\n' }))
    assert.equal(r.lang, 'rust')
  })
})

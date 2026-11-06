/**
 * 执行块「展示块判别 / 解析」纯函数测试（2026-11-05，对齐 DSH ToolRow 9 类卡片）。
 *
 * 跑法：node --test tests/execution-blocks.test.ts
 * 守护：工具名 → 卡片类型的映射不能漂移；文本反推不能抛异常、不能丢内容。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  blockModelOf,
  headTailCap,
  languageForPath,
  parseExitStatus,
  fileTargetOf,
  looksLikeDiff,
  CHAT_DIFF_MAX_LINES,
  CHAT_READ_MAX_LINES,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/blocks/block-model.ts'
import type { ToolCallNode } from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

let SEQ = 900
function tool(name: string, argsRaw: string, phase: ToolCallNode['phase'] = 'done', over: Partial<ToolCallNode> = {}): ToolCallNode {
  SEQ += 1
  return {
    kind: 'tool-call', key: `tc:${SEQ}`, seq: SEQ, at: 1000 + SEQ, turn: 1, step: 1,
    callId: `c-${SEQ}`, name, argsRaw, phase, resultText: '', resultAt: null,
    resultIsError: false, resultCode: null, resultReason: null, ...over,
  }
}

/* ── 1. 工具名 → 卡片类型（DSH ToolRow:334-442 的互斥顺序） ── */

describe('blockModelOf 判别', () => {
  it('ask_user_question → ask', () => {
    const b = blockModelOf(tool('ask_user_question', JSON.stringify({ questions: [{ question: '要继续吗？', options: ['继续', '停止'] }] })))
    assert.equal(b.kind, 'ask')
    if (b.kind !== 'ask') return
    assert.equal(b.questions[0]?.question, '要继续吗？')
    assert.deepEqual(b.questions[0]?.options, ['继续', '停止'])
    assert.equal(b.answered, false)
  })

  it('bash → terminal，剥离退出码并保留 cwd', () => {
    const b = blockModelOf(tool('bash', JSON.stringify({ command: 'pnpm build\npnpm test', cwd: 'E:/Project/dasep' }), 'done', {
      resultText: '> build ok\n[exit code: 1]',
    }))
    assert.equal(b.kind, 'terminal')
    if (b.kind !== 'terminal') return
    assert.equal(b.command, 'pnpm build\npnpm test')
    assert.equal(b.cwd, 'E:/Project/dasep')
    assert.equal(b.output, '> build ok')
    assert.equal(b.exit?.label, '退出码 1')
    assert.equal(b.error, false)
  })

  it('信号终止也有胶囊', () => {
    const b = blockModelOf(tool('pwsh', '{"command":"sleep 100"}', 'error', { resultText: 'running\n[killed by signal: SIGKILL]' }))
    assert.equal(b.kind, 'terminal')
    if (b.kind !== 'terminal') return
    assert.equal(b.exit?.signal, 'SIGKILL')
    assert.equal(b.error, true)
  })

  it('write → diff（结果像 diff）', () => {
    const diff = '--- a/main.rs\n+++ b/main.rs\n+fn main() {}\n-old\n'
    const b = blockModelOf(tool('write', JSON.stringify({ path: 'src/main.rs', content: 'x' }), 'done', { resultText: diff }))
    assert.equal(b.kind, 'diff')
    if (b.kind !== 'diff') return
    assert.equal(b.path, 'src/main.rs')
    assert.equal(b.lang, 'rust')
    assert.equal(b.text, diff)
  })

  it('edit → diff（patch 在参数里，结果不是 diff）', () => {
    const patch = '--- a/a.ts\n+++ b/a.ts\n+new\n-old\n'
    const b = blockModelOf(tool('edit', JSON.stringify({ path: 'a.ts', patch }), 'done', { resultText: 'ok' }))
    assert.equal(b.kind, 'diff')
    if (b.kind !== 'diff') return
    assert.equal(b.text, patch)
    assert.equal(b.lang, 'typescript')
  })

  it('read → read，剥掉工具自带的行号', () => {
    const b = blockModelOf(tool('read', '{"path":"src/a.ts"}', 'done', {
      resultText: '  1\tconst a = 1\n  2\tconst b = 2\n  3\texport { a, b }\n',
    }))
    assert.equal(b.kind, 'read')
    if (b.kind !== 'read') return
    assert.equal(b.lines[0], 'const a = 1')
    assert.equal(b.total, 3)
    assert.equal(b.lang, 'typescript')
  })

  it('grep → search/matches，按文件分组带行号', () => {
    const result = 'src/a.ts:12: export const a = 1\nsrc/a.ts:20: console.log(a)\nsrc/b.ts:3: import { a }'
    const b = blockModelOf(tool('grep', '{"pattern":"a"}', 'done', { resultText: result }))
    assert.equal(b.kind, 'search')
    if (b.kind !== 'search') return
    assert.equal(b.shape, 'matches')
    assert.equal(b.files.length, 2)
    assert.equal(b.files[0]?.matches[0]?.line, 12)
    assert.equal(b.files[0]?.matches[0]?.text, 'export const a = 1')
  })

  it('glob → search/paths', () => {
    const b = blockModelOf(tool('glob', '{"pattern":"**/*.ts"}', 'done', { resultText: 'src/a.ts\nsrc/b.ts\n' }))
    assert.equal(b.kind, 'search')
    if (b.kind !== 'search') return
    assert.equal(b.shape, 'paths')
    assert.equal(b.paths.length, 2)
  })

  it('无法解析的搜索结果退回 paths + recovery，不丢原文', () => {
    const text = 'Found 3 matches\n---\nsomething else'
    const b = blockModelOf(tool('grep', '{}', 'done', { resultText: text }))
    assert.equal(b.kind, 'search')
    if (b.kind !== 'search') return
    assert.equal(b.shape, 'paths')
    assert.equal(b.recovery, text)
  })

  it('web_search → web，JSON sources', () => {
    const b = blockModelOf(tool('web_search', '{"query":"dsh"}', 'done', {
      resultText: JSON.stringify({ answer: '答案', results: [{ url: 'https://a.com', title: 'A', snippet: '摘要' }] }),
    }))
    assert.equal(b.kind, 'web')
    if (b.kind !== 'web') return
    assert.equal(b.mode, 'search')
    assert.equal(b.answer, '答案')
    assert.equal(b.sources[0]?.title, 'A')
  })

  it('web_fetch → web，带 URL 与 HTTP 状态', () => {
    const b = blockModelOf(tool('web_fetch', '{"url":"https://example.com"}', 'done', {
      resultText: 'HTTP/1.1 200 OK\n\n# Title',
    }))
    assert.equal(b.kind, 'web')
    if (b.kind !== 'web') return
    assert.equal(b.mode, 'fetch')
    assert.equal(b.status, 200)
    assert.equal(b.url, 'https://example.com')
  })

  it('read_image → image（数据缺失时给说明，不伪造图片）', () => {
    const b = blockModelOf(tool('read_image', '{"path":"shot.png"}', 'done', { resultText: '一张截图' }))
    assert.equal(b.kind, 'image')
    if (b.kind !== 'image') return
    assert.equal(b.path, 'shot.png')
    assert.equal(b.src, null)
    assert.match(b.note, /投影只保留文本块/)
  })

  it('todo_write → details，checklist + expandedSummary', () => {
    const b = blockModelOf(tool('todo_write', JSON.stringify({
      todos: [{ content: '搭骨架', status: 'completed' }, { content: '写展示块', status: 'in_progress' }],
    })))
    assert.equal(b.kind, 'details')
    if (b.kind !== 'details') return
    assert.equal(b.todos.length, 2)
    assert.equal(b.todos[0]?.status, 'done')
    assert.equal(b.todos[1]?.status, 'active')
    assert.equal(b.expandedSummary, '1/2 已完成 · 写展示块')
  })

  it('subagent → details 字段卡', () => {
    const b = blockModelOf(tool('subagent_review', '{"task":"review code","description":"检查实现"}', 'done', { resultText: 'ok' }))
    assert.equal(b.kind, 'details')
    if (b.kind !== 'details') return
    assert.equal(b.fields.some((f) => f.label === '任务' && f.value === 'review code'), true)
    assert.equal(b.note, 'ok')
  })

  it('run_code → code', () => {
    const b = blockModelOf(tool('run_code', JSON.stringify({ code: 'print(1)', language: 'python' }), 'done', { resultText: '1' }))
    assert.equal(b.kind, 'code')
    if (b.kind !== 'code') return
    assert.equal(b.lang, 'python')
    assert.equal(b.code, 'print(1)')
    assert.equal(b.output, '1')
  })

  it('未知工具 → io 兜底，输入/输出都不丢', () => {
    const b = blockModelOf(tool('some_unknown_tool', '{"foo":"bar"}', 'done', { resultText: 'result text' }))
    assert.equal(b.kind, 'io')
    if (b.kind !== 'io') return
    assert.match(b.input, /"foo": "bar"/)
    assert.equal(b.output, 'result text')
  })

  it('所有工具（含异常/空参数/半截 JSON）都不抛异常且返回合法 kind', () => {
    const cases = [
      tool('bash', '{"command":"half', 'running'),
      tool('write', '', 'interrupted'),
      tool('read', '{}', 'error'),
      tool('grep', '{}'),
      tool('read_image', '{}'),
      tool('web_search', '{}'),
      tool('ask_user_question', '{}'),
      tool('', ''),
    ]
    for (const t of cases) {
      const b = blockModelOf(t)
      assert.ok(typeof b.kind === 'string' && b.kind.length > 0, `${t.name} 必须返回块`)
    }
  })
})

/* ── 2. 通用解析工具 ── */

describe('块解析工具', () => {
  it('headTailCap：head/tail 各一半，hidden 计数正确', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `L${i}`)
    const cap = headTailCap(lines, CHAT_DIFF_MAX_LINES)
    assert.equal(cap.head.length, 5)
    assert.equal(cap.tail.length, 4)
    assert.equal(cap.hidden, 11)
    assert.equal(cap.tail[cap.tail.length - 1], 'L19')
    assert.equal(headTailCap(lines.slice(0, 3), CHAT_READ_MAX_LINES).hidden, 0)
  })

  it('languageForPath 覆盖常见扩展名', () => {
    assert.equal(languageForPath('src/main.rs'), 'rust')
    assert.equal(languageForPath('a.tsx'), 'typescript')
    assert.equal(languageForPath('a.py'), 'python')
    assert.equal(languageForPath('a.unknownext'), '')
    assert.equal(languageForPath(null), '')
  })

  it('parseExitStatus 同时支持退出码与信号', () => {
    assert.deepEqual(parseExitStatus('out\n[exit code: 2]'), { output: 'out', exit: { code: 2, label: '退出码 2' } })
    assert.equal(parseExitStatus('out\n[killed by signal: SIGTERM]').exit?.signal, 'SIGTERM')
    assert.equal(parseExitStatus('plain output').exit, null)
  })

  it('fileTargetOf 行号与 URL 排除', () => {
    assert.deepEqual(fileTargetOf('{"path":"a.ts#L12"}'), { path: 'a.ts', line: 12 })
    assert.equal(fileTargetOf('{"url":"https://x.com"}'), null)
  })

  it('looksLikeDiff 认 +++ 头', () => {
    assert.equal(looksLikeDiff('--- a\n+++ b\n+x\n-y'), true)
  })
})

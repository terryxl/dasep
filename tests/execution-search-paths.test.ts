/**
 * 搜索结果「状态行过滤 + 相对路径补全」单测（2026-11-06 真机反馈）。
 *
 * 真源：会话 jsonl 里 glob 的 `tool/result` 有两个 text 块 —— 第一块是状态
 * 「执行成功！」，第二块才是 19 行相对路径；`meta.total=19`。前端投影层把两块
 * join 成 resultText，于是状态行被当成一个文件渲染成链接、计数还多 1。
 * 工具参数 `path` 里带的是绝对根目录，可用来补全相对路径供分屏打开。
 *
 * 跑法：node --test tests/execution-search-paths.test.ts
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { blockModelOf } from '../dasep-component/src/chat-view/components/chat/turn/execution/blocks/block-model.ts'
import { buildRowModel } from '../dasep-component/src/chat-view/components/chat/turn/execution/row-model.ts'
import { searchTailOf } from '../dasep-component/src/chat-view/components/chat/turn/execution/summary.ts'
import {
  isSearchStatusLine, isLikelyPathLine, searchPathLines,
  resolveSearchPath, searchBaseDirOf,
} from '../dasep-component/src/chat-view/components/chat/turn/execution/search-lines.ts'
import type { ToolCallNode } from '../dasep-component/src/chat-view/components/chat/projection/chatProjection.ts'

const ROOT = 'E:\\dasepWorkSpace'
const RESULT = [
  '执行成功！',
  'dasep_log_analysis.md',
  '月报.xlsx',
  '1212.txt',
  'exports\\科目余额表-人民币前十.xlsx',
  'doc-write\\nihao_document.docx',
].join('\n')

function tool(name: string, argsRaw: string, resultText: string): ToolCallNode {
  return {
    kind: 'tool-call', key: 'tc:1', seq: 1, at: 1000, turn: 1, step: 1,
    callId: 'c-1', name, argsRaw, phase: 'done', resultText, resultAt: null,
    resultIsError: false, resultCode: null, resultReason: null,
  }
}

describe('状态行判据', () => {
  it('整行状态被识别，正常文件名不被误杀', () => {
    for (const s of [
      '执行成功！', '执行失败', '成功', 'OK', 'No files', '未找到',
      'Showing 100 of 15034 paths.', 'Full sorted result stored at C:\\tmp\\x',
      'to search within it',
    ]) {
      assert.equal(isSearchStatusLine(s), true, s)
    }
    for (const s of ['成功案例.xlsx', '完成报告.md', 'src/a.ts', '月报.xlsx', 'OK.txt']) {
      assert.equal(isSearchStatusLine(s), false, s)
    }
  })

  it('路径行过滤只去状态行，不误删裸文件名 / 中文子目录', () => {
    assert.deepEqual(searchPathLines(RESULT), [
      'dasep_log_analysis.md', '月报.xlsx', '1212.txt',
      'exports\\科目余额表-人民币前十.xlsx', 'doc-write\\nihao_document.docx',
    ])
    assert.equal(isLikelyPathLine('月报.xlsx'), true)
    assert.equal(isLikelyPathLine('执行成功！'), false)
  })
})

describe('相对路径补全', () => {
  it('盘符根目录 + 裸文件名 / 子目录', () => {
    assert.equal(resolveSearchPath(ROOT, '月报.xlsx'), 'E:\\dasepWorkSpace\\月报.xlsx')
    assert.equal(resolveSearchPath(ROOT, 'exports\\科目余额表-人民币前十.xlsx'),
      'E:\\dasepWorkSpace\\exports\\科目余额表-人民币前十.xlsx')
    assert.equal(resolveSearchPath('E:\\dasepWorkSpace\\', 'a/b.ts'),
      'E:\\dasepWorkSpace\\a\\b.ts')
  })

  it('已是绝对路径 / 无根目录 / URL 时不乱拼', () => {
    assert.equal(resolveSearchPath(ROOT, 'D:\\other\\a.ts'), 'D:\\other\\a.ts')
    assert.equal(resolveSearchPath(ROOT, 'E:/other/a.ts'), 'E:\\other\\a.ts')
    assert.equal(resolveSearchPath(ROOT, '\\\\nas\\share\\a.ts'), '\\\\nas\\share\\a.ts')
    assert.equal(resolveSearchPath(null, '月报.xlsx'), '月报.xlsx')
    assert.equal(resolveSearchPath(ROOT, 'https://a.com/x'), 'https://a.com/x')
  })

  it('POSIX 根目录用正斜杠', () => {
    assert.equal(resolveSearchPath('/home/u/proj/', 'src/a.ts'), '/home/u/proj/src/a.ts')
  })

  it('从工具参数取根目录，含通配符的 pattern 不能当根目录', () => {
    assert.equal(searchBaseDirOf({ path: ROOT, pattern: '**/*' }, ''), ROOT)
    assert.equal(searchBaseDirOf({ pattern: '**/*', directory: '/tmp/w' }, ''), '/tmp/w')
    assert.equal(searchBaseDirOf({ pattern: '**/*' }, ''), null)
    // 流式期 JSON 未闭合时靠字段前缀兜底。
    assert.equal(searchBaseDirOf(null, '{"path":"E:\\\\dasepWorkSpace","pattern":"**/*"}'), ROOT)
  })
})

describe('blockModelOf 端到端', () => {
  const args = JSON.stringify({ path: ROOT, pattern: '**/*', recursive: true })

  it('glob：状态行不进列表、计数准确、带出 baseDir', () => {
    const b = blockModelOf(tool('glob', args, RESULT))
    assert.equal(b.kind, 'search')
    if (b.kind !== 'search') return
    assert.equal(b.shape, 'paths')
    assert.equal(b.paths.length, 5)
    assert.equal(b.paths[0], 'dasep_log_analysis.md')
    assert.equal(b.baseDir, ROOT)
    assert.equal(resolveSearchPath(b.baseDir, b.paths[1] ?? ''),
      'E:\\dasepWorkSpace\\月报.xlsx')
    assert.equal(searchTailOf(b), '5 个路径 · dasep_log_analysis.md')
  })

  it('grep：命中行的相对路径同样带 baseDir', () => {
    const b = blockModelOf(tool('grep', args,
      '执行成功！\nsrc/a.ts:12: foo\nsrc/b.ts:3: bar'))
    assert.equal(b.kind, 'search')
    if (b.kind !== 'search') return
    assert.equal(b.shape, 'matches')
    assert.equal(b.files.length, 2)
    assert.equal(b.baseDir, ROOT)
    assert.equal(resolveSearchPath(b.baseDir, b.files[0]?.path ?? ''),
      'E:\\dasepWorkSpace\\src\\a.ts')
  })
})

describe('折叠行尾不挂搜索根目录', () => {
  const row = (name: string, argsRaw: string, resultText: string) =>
    buildRowModel({ kind: 'tool', tool: tool(name, argsRaw, resultText) }, false)

  it('glob 的 args.path 是根目录时不显示单个目标文件链接', () => {
    const r = row('glob', JSON.stringify({ path: ROOT, pattern: '**/*' }), RESULT)
    assert.equal(r.filePath, null)
    assert.equal(r.fileLine, null)
  })

  it('指向具体文件的入口仍保留（file_path 与 cwd 不同）', () => {
    const r = row('grep', JSON.stringify({ cwd: ROOT, file_path: 'src/a.ts', pattern: 'foo' }),
      'src/a.ts:1: foo')
    assert.equal(r.filePath, 'src/a.ts')
  })
})

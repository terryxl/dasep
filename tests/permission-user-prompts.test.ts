/**
 * 权限矩阵 8.3 用户输入提示词语料守护测试
 *
 * 验证：
 *   1. JSON 可解析且 schema 完整；
 *   2. 11 类 × 3 档 = 33 个 cell 齐、id 唯一、decision 在合法词表内；
 *   3. 每个 cell 至少有一句非空提示词；
 *   4. 合并场景覆盖的 cell 真实存在；
 *   5. 三档综合提示词均非空。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert'
import { test, describe } from 'node:test'

const _dirname = dirname(fileURLToPath(import.meta.url))
const jsonPath = join(_dirname, '..', 'dasep-desktop', 'data', 'permission-user-prompts.json')
const raw = readFileSync(jsonPath, 'utf8')
const corpus = JSON.parse(raw) as {
  version: number
  description: string
  modes: Record<string, string>
  legend: Record<string, string>
  cells: Array<{
    id: string
    category: string
    categoryName: string
    mode: string
    decision: string
    prompts: string[]
    note?: string
  }>
  mergedScenarios: Array<{
    id: string
    title: string
    prompt: string
    touchedCells: string[]
    expectations: Record<string, string>
  }>
  modePrompts: Record<string, string[]>
}

const EXPECTED_CATEGORIES = [
  'read',
  'writeInside',
  'writeOutside',
  'commandReadOnly',
  'commandWriteBuild',
  'commandDangerous',
  'commandNetwork',
  'webSearch',
  'webFetch',
  'pluginCodeDelegate',
  'protectedPaths',
]

const EXPECTED_MODES = ['read-only', 'workspace-write', 'danger-full-access']
const VALID_DECISIONS = ['allow', 'ask', 'deny', 'sandbox']

describe('permission-user-prompts.json 结构', () => {
  test('顶层字段完整', () => {
    assert.equal(typeof corpus.version, 'number')
    assert.ok(corpus.description.length > 0)
    assert.deepEqual(Object.keys(corpus.modes).sort(), EXPECTED_MODES.slice().sort())
    assert.ok(Object.keys(corpus.legend).length > 0)
    assert.ok(Array.isArray(corpus.cells))
    assert.ok(Array.isArray(corpus.mergedScenarios))
    assert.ok(typeof corpus.modePrompts === 'object')
  })

  test('33 个 cell 齐、id 唯一、决策合法', () => {
    const ids = new Set<string>()
    for (const cell of corpus.cells) {
      const expectedId = `${cell.category}.${cell.mode}`
      assert.equal(cell.id, expectedId, `cell id 应为 ${expectedId}`)
      assert.ok(EXPECTED_CATEGORIES.includes(cell.category), `未知 category: ${cell.category}`)
      assert.ok(EXPECTED_MODES.includes(cell.mode), `未知 mode: ${cell.mode}`)
      assert.ok(VALID_DECISIONS.includes(cell.decision), `非法 decision: ${cell.decision}`)
      assert.ok(cell.prompts.length > 0, `${cell.id}: 至少有一句提示词`)
      for (const p of cell.prompts) assert.ok(p.trim().length > 0, `${cell.id}: 空提示词`)
      assert.ok(!ids.has(cell.id), `重复 id: ${cell.id}`)
      ids.add(cell.id)
    }
    assert.equal(ids.size, EXPECTED_CATEGORIES.length * EXPECTED_MODES.length)
  })

  test('合并场景引用的 cell 存在', () => {
    const validCells = new Set(corpus.cells.map((c) => c.category))
    for (const s of corpus.mergedScenarios) {
      assert.ok(s.id.length > 0)
      assert.ok(s.prompt.trim().length > 0)
      assert.ok(s.touchedCells.length > 0)
      for (const c of s.touchedCells) {
        assert.ok(validCells.has(c), `合并场景 ${s.id} 引用了未知 cell: ${c}`)
      }
      for (const mode of EXPECTED_MODES) {
        assert.ok(s.expectations[mode]?.trim().length, `合并场景 ${s.id} 缺少 ${mode} 预期`)
      }
    }
  })

  test('逐档综合提示词非空', () => {
    for (const mode of EXPECTED_MODES) {
      const list = corpus.modePrompts[mode]
      assert.ok(Array.isArray(list) && list.length > 0, `${mode}: 缺综合提示词`)
      for (const p of list) assert.ok(p.trim().length > 0, `${mode}: 空综合提示词`)
    }
  })
})

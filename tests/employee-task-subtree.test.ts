/**
 * 删主任务连带子任务（2026-11-27）：子树判据回归。
 * 判据与前端 TaskBoard.groupTasks 一致：parentTaskId 优先，其次 blockedBy[0] 串行链。
 *
 * 跑法：`node --test tests/employee-task-subtree.test.ts`
 * 前置：dasep-modules/dasep-employee/backend 已 `tsc -p`（测试 import dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectTaskSubtree } from '../dasep-modules/dasep-employee/backend/dist/domain/task-subtree.js'

interface Node {
  readonly id: string
  readonly parentTaskId: string | null
  readonly blockedBy: readonly string[]
}
const n = (id: string, parentTaskId: string | null = null, blockedBy: readonly string[] = []): Node => ({
  id,
  parentTaskId,
  blockedBy,
})
const ids = (nodes: readonly Node[]) => nodes.map((t) => t.id)

test('parentTaskId 直连与多层后代都算子任务', () => {
  const tasks = [n('root'), n('a', 'root'), n('b', 'a'), n('c', 'b'), n('other')]
  const { root, descendants } = collectTaskSubtree(tasks, 'root')
  assert.equal(root?.id, 'root')
  assert.deepEqual(ids(descendants), ['a', 'b', 'c'])
})

test('没有 parent 时沿 blockedBy 串行链归类', () => {
  const tasks = [n('root'), n('t2', null, ['root']), n('t3', null, ['t2']), n('elsewhere', null, ['outside'])]
  const { descendants } = collectTaskSubtree(tasks, 'root')
  assert.deepEqual(ids(descendants), ['t2', 't3'])
})

test('parentTaskId 优先于 blockedBy：协办子任务不会被串行链带偏', () => {
  const tasks = [n('root'), n('串行', null, ['root']), n('协办', '别处', ['root'])]
  const { descendants } = collectTaskSubtree(tasks, 'root')
  assert.deepEqual(ids(descendants), ['串行'])
})

test('成环与父任务不在集合内都不会误删', () => {
  const ring = [n('root'), n('x', null, ['y']), n('y', null, ['x'])]
  assert.deepEqual(ids(collectTaskSubtree(ring, 'root').descendants), [])
  const missingParent = [n('root'), n('orphan', 'not-in-team', ['root'])]
  assert.deepEqual(ids(collectTaskSubtree(missingParent, 'root').descendants), [])
})

test('root 不存在返回空集合；依赖子任务的后继仍算子任务，无关任务不算', () => {
  assert.deepEqual(collectTaskSubtree([n('a')], 'gone').descendants, [])
  const tasks = [n('root'), n('child', 'root'), n('successor', null, ['child']), n('unrelated')]
  const { descendants } = collectTaskSubtree(tasks, 'root')
  // successor 在任务板上也折叠在 root 名下（child → successor），删 root 时一起删，
  // 因此也不会被当成「集合外依赖方」阻断；真正无关的任务不进子树。
  assert.deepEqual(ids(descendants), ['child', 'successor'])
  assert.equal(descendants.some((t) => t.id === 'unrelated'), false)
})

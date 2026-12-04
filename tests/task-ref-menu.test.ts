/**
 * 2026-12-03「# 历史任务」弹层回归：选中后弹层必须关闭、查询仍允许带空格。
 * 纯逻辑零依赖：node --test tests/task-ref-menu.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  hashTokenAt, isTaskRefTagFragment, shouldOpenTaskRefMenu,
} from '../dasep-modules/dasep-employee/frontend/workspaces/employees/taskRefMenu.model.ts'

const TAG = '#任务「H5单页网站架构文档」·管家→管家'

test('查询允许带空格，且只认「行首/空白后、结束在光标处」的 #', () => {
  const q = '#H5 静态'
  assert.deepEqual(hashTokenAt(q, q.length), { start: 0, end: q.length, query: 'H5 静态' })
  assert.deepEqual(shouldOpenTaskRefMenu(q, q.length, [TAG]), { start: 0, end: q.length, query: 'H5 静态' })
  // 正文中间那个 #（前面不是空白）不该弹
  assert.equal(hashTokenAt('abc#H5', 6), null)
})

test('只认完整已登记标签；单个 # / 短前缀必须照常弹（二次回归）', () => {
  assert.equal(isTaskRefTagFragment(TAG, [TAG]), true)          // 完整标签
  assert.equal(isTaskRefTagFragment(`${TAG} `, [TAG]), true)   // 选中后插入的尾空格
  assert.equal(isTaskRefTagFragment('#', [TAG]), false)        // 刚敲下 #（所有标签都以 # 开头，不能算前缀命中）
  assert.equal(isTaskRefTagFragment('#任', [TAG]), false)      // 标签前缀不算已选中
  assert.equal(isTaskRefTagFragment('#任务「H5', [TAG]), false)
  assert.equal(isTaskRefTagFragment('#H5', [TAG]), false)
})

test('选中后：完整标签 / 选完继续打字 —— 弹层保持关闭', () => {
  const done = `${TAG} `
  assert.equal(shouldOpenTaskRefMenu(done, done.length, [TAG]), null)
  const typed = `${TAG} 根据方案实现H5主页开发`
  assert.equal(shouldOpenTaskRefMenu(typed, typed.length, [TAG]), null)
})

test('回归：输入单个 # 要弹（空 query = 列全部历史任务）', () => {
  assert.deepEqual(shouldOpenTaskRefMenu('#', 1, [TAG]), { start: 0, end: 1, query: '' })
  assert.equal(shouldOpenTaskRefMenu('#任', 2, [TAG])?.query, '任')
})

test('选完再打一个新 # 仍可继续选第二枚任务', () => {
  const second = `${TAG} 再看 #架构`
  assert.equal(shouldOpenTaskRefMenu(second, second.length, [TAG])?.query, '架构')
})

test('没登记任何标签时，手打 # 正常弹', () => {
  assert.equal(shouldOpenTaskRefMenu('#随手写的', '#随手写的'.length, [])?.query, '随手写的')
})

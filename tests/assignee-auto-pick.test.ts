/**
 * 真人拒绝指定 → 管家自动指派「最合适的人」判据回归（2026-12-05）。
 *
 * 口径：确定性打分（语义标签/姓名/角色 2-gram），不内置行业岗位模板；
 * 无候选/全被排除 → undefined，调用方必须明确失败，绝不落 ownerId=null 的未分配任务。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { pickBestAssigneeForTasks } from '../dasep-modules/dasep-employee/backend/dist/domain/assignee-resolve.js'

const TASKS = [
  { title: 'H5 单页官网前端开发（Vue3+Vite+TS+SCSS，8 个 section + 锚点路由 + 内容驱动）' },
]

test('按任务标题里的前端关键词挑到前端岗，而不是通用岗', () => {
  const picked = pickBestAssigneeForTasks(TASKS, [
    { id: 'general', name: '任务执行专员', role: '通用执行' },
    { id: 'fe', name: '前端开发工程师', role: '前端开发', capabilityTags: ['frontend'] },
  ])
  assert.equal(picked?.id, 'fe')
  assert.ok(picked?.name.includes('前端'))
})

test('候选人被排除（Lead 本人）时不选他', () => {
  const picked = pickBestAssigneeForTasks(TASKS, [
    { id: 'lead', name: '管家', role: '团队管家', capabilityTags: ['frontend'] },
    { id: 'fe', name: '网页应用模块专员', role: '网页应用模块开发' },
  ], ['lead'])
  assert.equal(picked?.id, 'fe')
})

test('无候选 / 空任务 / 全被排除 → undefined（调用方据此明确失败）', () => {
  assert.equal(pickBestAssigneeForTasks(TASKS, []), undefined)
  assert.equal(pickBestAssigneeForTasks([], [{ id: 'a', name: '员工A' }]), undefined)
  assert.equal(pickBestAssigneeForTasks(TASKS, [{ id: 'a', name: '员工A' }], ['a']), undefined)
})

test('语义标签命中可比姓名更具体：H5 页面任务优先 frontend 标签持有者', () => {
  const picked = pickBestAssigneeForTasks(
    [{ title: '官网首页 H5 静态页面实现', description: 'Vue3 + SCSS 落地' }],
    [
      { id: 'a', name: '甲', role: '执行', capabilityTags: ['frontend', 'vue'] },
      { id: 'b', name: '乙', role: '执行', capabilityTags: ['qa'] },
    ],
  )
  assert.equal(picked?.id, 'a')
})

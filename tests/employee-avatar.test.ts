/**
 * 员工头像分配测试（2026-11-25）。
 *
 * 守三条口径：同批不重样 / 优先避开全库已用 / 同 seed 结果稳定。
 * 跑法：`node --test tests/employee-avatar.test.ts`（需先编译模块后端 dist）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignEmployeeAvatars, EMPLOYEE_AVATAR_IDS } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'

test('同批员工头像不重样（技能建团队最常见的 3–6 人）', () => {
  for (const n of [3, 5, 6]) {
    const ids = assignEmployeeAvatars(n, { seed: '巷口小馆运营团队' })
    assert.equal(ids.length, n)
    assert.equal(new Set(ids).size, n, `${n} 人应分到 ${n} 个不同 id，实际 ${JSON.stringify(ids)}`)
  }
})

test('优先避开全库已用（不与现有员工撞头像）', () => {
  const taken = ['a01', 'a02', 'a03', 'a04', 'a05']
  const ids = assignEmployeeAvatars(4, { seed: '新团队', taken })
  assert.equal(new Set(ids).size, 4)
  for (const id of ids) assert.ok(!taken.includes(id), `${id} 已被占用`)
})

test('同 seed 结果稳定（重试/重放不会换头像）', () => {
  assert.deepEqual(
    assignEmployeeAvatars(4, { seed: '巷口小馆' }),
    assignEmployeeAvatars(4, { seed: '巷口小馆' }),
  )
})

test('不同 seed 起点不同（不同批次不至于永远同一组）', () => {
  const a = assignEmployeeAvatars(3, { seed: '团队甲' })
  const b = assignEmployeeAvatars(3, { seed: '团队乙' })
  assert.notDeepEqual(a, b)
})

test('目录用满时仍能建（跨批允许撞色，但同批尽量不重样）', () => {
  const taken = EMPLOYEE_AVATAR_IDS
  const ids = assignEmployeeAvatars(40, { seed: '挤爆', taken })
  assert.equal(ids.length, 40)
  assert.equal(new Set(ids.slice(0, EMPLOYEE_AVATAR_IDS.length)).size, EMPLOYEE_AVATAR_IDS.length)
  for (const id of ids) assert.ok(EMPLOYEE_AVATAR_IDS.includes(id), `${id} 不在目录内`)
})

test('空批次返回空数组（不多发/不报错）', () => {
  assert.deepEqual(assignEmployeeAvatars(0), [])
})

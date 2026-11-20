/**
 * 「读真实数据」这条新入口的两件可测事实（2026-11-20）：
 *
 * 1. **演示目录不受影响**：`queryTableLive` 在没有真实系统支撑时必须与 `queryTable`
 *    逐字相同（否则接上游的动作会悄悄改掉本地 demo 的行为）；
 * 2. **上游响应的外壳能被正确剥开**：各系统包的分页结构不一样，取错一层就等于"查不到数据"，
 *    而"查不到"又会被模型解释成"没有记录"——比报错更难查。
 *
 * 真发请求的那一段（网络 / 401 / 500）不在单测里造，靠真机冒烟：它只是 `execForgeOp` 的调用方。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickUpstreamItems, queryTable, queryTableLive } from '../src/table-query.ts'
import { installTestApprovalCenter } from './approval-harness.ts'

installTestApprovalCenter()

const BAL = 'yonyou-prod.subject-balance'

test('演示目录：queryTableLive 与 queryTable 结果一致（不因新入口改变本地行为）', async () => {
    const sync = queryTable(BAL, { limit: 5 })
    const live = await queryTableLive(BAL, { limit: 5 })
    assert.deepEqual(live, sync)
})

test('剥外壳：直接数组', () => {
    const rows = pickUpstreamItems([{ id: 1 }, { id: 2 }])
    assert.equal(rows.length, 2)
})

test('剥外壳：data.rows（最常见的分页外壳）', () => {
    const rows = pickUpstreamItems({ code: 0, data: { total: 2, rows: [{ id: 'a' }, { id: 'b' }] } })
    assert.deepEqual(rows.map((r) => r.id), ['a', 'b'])
})

test('剥外壳：result.records / list / items 都能命中', () => {
    assert.equal(pickUpstreamItems({ result: { records: [{ id: 1 }] } }).length, 1)
    assert.equal(pickUpstreamItems({ list: [{ id: 1 }] }).length, 1)
    assert.equal(pickUpstreamItems({ items: [{ id: 1 }] }).length, 1)
})

test('剥外壳：resultPath 优先（契约里写了就照它走）', () => {
    const body = { data: { page: { list: [{ id: 'x' }] } }, rows: [{ id: 'wrong' }] }
    const rows = pickUpstreamItems(body, 'data.page.list')
    assert.deepEqual(rows.map((r) => r.id), ['x'])
})

test('剥外壳：认不出来就返回空数组（不猜、不合成）', () => {
    assert.deepEqual(pickUpstreamItems({ code: 500, msg: '失败' }), [])
    assert.deepEqual(pickUpstreamItems(null), [])
    assert.deepEqual(pickUpstreamItems('ok'), [])
})

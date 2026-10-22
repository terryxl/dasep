/**
 * 业务表取数内核测试（`data/table-query.ts`）。
 *
 * 这一层是 **mock 与云端的唯一分界**：它错了，工具层只会把它忠实地转发给模型。
 * 重点覆盖四件容易静默写错的事：
 *   1. **坐标**：`table` = `<connectorId>.<entity>`（= toolId 去掉 `.list`），不是 `businessId`；
 *   2. **授权优先**：未授权 / 连接器被停用要在「有没有契约」之前判出来（否则错误码变成探针）；
 *   3. **字段策略**：隐藏字段不进结果、不可筛选；脱敏字段读出的是 `******`；
 *   4. **「前 N 条」有稳定语义**：无排序时按布局 `defaultSort`（缺省主键升序）。
 *
 * 跑法：`node --test tests/table-query.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { TableQueryError, listTables, queryTable, resolveTable } from '../data/table-query.ts'
import { installTestApprovalCenter } from './approval-harness.ts'

// table-query 的判定数据（授权 / 目录）来自审批中枢注册表；装配测试中枢后再跑用例。
installTestApprovalCenter()

const BALANCE = 'yonyou-prod.subject-balance'

/** 断言抛出指定 code 的 TableQueryError（顺便证明不是别的异常）。 */
function throwsCode(fn: () => unknown, code: string): void {
    assert.throws(fn, (error: unknown) => {
        assert.ok(error instanceof TableQueryError, `应抛 TableQueryError，实际：${String(error)}`)
        assert.equal(error.code, code)
        return true
    })
}

test('坐标解析：table 是 connectorId.entity，toolId 再加 .list', () => {
    const resolved = resolveTable(BALANCE)
    assert.equal(resolved.toolId, `${BALANCE}.list`)
    assert.equal(resolved.connectorId, 'yonyou-prod')
    assert.equal(resolved.title, '科目余额表')
    // 有 fixture ⇒ viewId 是 ResourceSpec.id（不是 mcp: 占位）
    assert.ok(resolved.spec.id.startsWith('openapi:'), resolved.spec.id)
})

test('未知 / 空坐标 → unknown_table（含取数入口）', () => {
    throwsCode(() => queryTable('', {}), 'unknown_table')
    throwsCode(() => queryTable('nope.nothing', {}), 'unknown_table')
})

test('未授权的表 → unauthorized（在契约检查之前）', () => {
    // 财务报表在 mock 授权清单里没有条目（UNAUTHORIZED 集合）
    throwsCode(() => queryTable('yonyou-prod.finance-report', {}), 'unauthorized')
})

test('连接器被显式拒绝 → connector_denied（一票否决，优先于表级授权）', () => {
    throwsCode(() => queryTable('wecom-prod.customer', {}), 'connector_denied')
})

test('没字段契约的表 → no_contract，且错误里直接告诉模型能查哪些', () => {
    try {
        queryTable('oa-prod.leave', {})
        assert.fail('应当抛错')
    } catch (error) {
        assert.ok(error instanceof TableQueryError)
        assert.equal(error.code, 'no_contract')
        assert.match(error.message, /yonyou-prod\.subject-balance/)
    }
})

test('listTables 只列有契约（可查）的表', () => {
    const tables = listTables().map((t) => t.table)
    assert.deepEqual(tables, ['yonyou-prod.voucher', 'yonyou-prod.subject-balance', 'yonyou-prod.asset-card'])
})

test('「前十条」= 默认排序取前 10 条，并带回实际排序与 hasMore', () => {
    const result = queryTable(BALANCE, { limit: 10 })
    assert.equal(result.returned, 10)
    assert.equal(result.rows.length, 10)
    assert.equal(result.total, 16)
    assert.deepEqual(result.orderBy, { field: 'id', dir: 'asc' })
    assert.equal(result.hasMore, true)
    // 默认排序是 id 升序 ⇒ 第一条是最小科目编码
    assert.equal(result.rows[0]?.id, '1001')
})

test('筛选：中文枚举标签与真实值等价（币种是人民币 ≡ CNY）', () => {
    const byLabel = queryTable(BALANCE, { filter: [{ field: 'currency', value: '人民币' }], limit: 200 })
    const byValue = queryTable(BALANCE, { filter: [{ field: 'currency', value: 'CNY' }], limit: 200 })
    assert.equal(byLabel.total, 16)
    assert.equal(byValue.total, 16)
    assert.deepEqual(byLabel.rows, byValue.rows)
})

test('筛选：多个条件是 AND；eq / ne / in / contains / gte 都按值比较', () => {
    const borrow = queryTable(BALANCE, { filter: [{ field: 'direction', value: '借' }], limit: 200 })
    const both = queryTable(BALANCE, {
        filter: [
            { field: 'direction', value: '借' },
            { field: 'currency', op: 'eq', value: 'CNY' },
        ],
        limit: 200,
    })
    assert.equal(borrow.total, 9)
    assert.equal(both.total, 9)

    const notBorrow = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'ne', value: '借' }], limit: 200 })
    assert.equal(notBorrow.total, 7)

    const inSet = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'in', value: ['借', '贷'] }], limit: 200 })
    assert.equal(inSet.total, 16)

    // ⚠️ contains 也必须落在「布局声明可筛」的字段上（subjectName 只在 searchable 里，
    //    用它会被 bad_filter 拦掉 —— 见下一条测试）
    const contains = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'contains', value: '借' }], limit: 200 })
    assert.equal(contains.total, 9)

    // 比较类算子同样只能落在可筛字段上（这里用 level；fixture 的行级次都是 1）
    const smallLevel = queryTable(BALANCE, { filter: [{ field: 'level', op: 'lte', value: 1 }], limit: 200 })
    assert.equal(smallLevel.total, 16)
    const bigLevel = queryTable(BALANCE, { filter: [{ field: 'level', op: 'gte', value: 2 }], limit: 200 })
    assert.equal(bigLevel.total, 0)
})

test('字段策略：隐藏字段既不进结果，也不能拿来筛选 / 排序', () => {
    const result = queryTable(BALANCE, { limit: 1 })
    assert.ok(!result.columns.some((c) => c.field === 'org'), 'org 是 hidden 字段，不能出现在列里')
    assert.equal(result.rows[0]?.org, undefined)
    throwsCode(() => queryTable(BALANCE, { filter: [{ field: 'org', value: '总部' }] }), 'unknown_field')
    throwsCode(() => queryTable(BALANCE, { orderBy: { field: 'org' } }), 'unknown_field')
})

test('未在布局里声明可筛的字段 → bad_filter（不给条件探测的余地）', () => {
    // subjectName 只在 searchable 里，不在 filters 里
    throwsCode(() => queryTable(BALANCE, { filter: [{ field: 'subjectName', value: '库存现金' }] }), 'bad_filter')
})

test('指定不存在的列 → unknown_field，并列出可选字段', () => {
    try {
        queryTable(BALANCE, { fields: ['nope'] })
        assert.fail('应当抛错')
    } catch (error) {
        assert.ok(error instanceof TableQueryError)
        assert.equal(error.code, 'unknown_field')
        assert.match(error.message, /subjectName/)
    }
})

test('排序：显式 orderBy 覆盖默认；desc 生效', () => {
    const result = queryTable(BALANCE, { orderBy: { field: 'endDebit', dir: 'desc' }, limit: 3 })
    assert.deepEqual(result.orderBy, { field: 'endDebit', dir: 'desc' })
    const values = result.rows.map((row) => Number(row.endDebit))
    assert.deepEqual(values, [...values].sort((a, b) => b - a))
    assert.equal(result.rows[0]?.id, '1601')
})

test('分页：offset 跳过后面几行，hasMore 归 false', () => {
    const page2 = queryTable(BALANCE, { limit: 10, offset: 10 })
    assert.equal(page2.returned, 6)
    assert.equal(page2.hasMore, false)
    // 16 行按 id 升序，第 11 条是 4001（前 10 条止于 2221）
    assert.equal(page2.rows[0]?.id, '4001')
})

test('limit 被夹在 [1, 200]（防一次拉爆上下文）', () => {
    assert.equal(queryTable(BALANCE, { limit: 999 }).limit, 200)
    assert.equal(queryTable(BALANCE, { limit: 0 }).limit, 1)
})

test('脱敏：masked 字段读出 ******（与页面详情同一个 maskValue）', () => {
    const result = queryTable('yonyou-prod.voucher', { fields: ['id', 'remark'], limit: 1 })
    assert.equal(result.rows[0]?.remark, '******')
    // 未被 mask 的列照常返回
    assert.match(String(result.rows[0]?.id), /.+/)
})

test('fields 收窄只影响返回列，不影响 total', () => {
    const narrow = queryTable(BALANCE, { fields: ['id', 'subjectName'], limit: 2 })
    assert.deepEqual(narrow.columns.map((c) => c.field), ['id', 'subjectName'])
    assert.deepEqual(Object.keys(narrow.rows[0] ?? {}).sort(), ['id', 'subjectName'])
    assert.equal(narrow.total, 16)
})

test('返回 shape 与云端对齐：rows / columns(label) / total / hasMore / dataScope', () => {
    const result = queryTable(BALANCE, { limit: 1 })
    assert.equal(typeof result.total, 'number')
    assert.equal(typeof result.hasMore, 'boolean')
    assert.deepEqual(result.dataScope, { kind: 'all' })
    assert.deepEqual(Object.keys(result.columns[0] ?? {}).sort(), ['field', 'label', 'type'])
    assert.equal(result.columns[0]?.label, '科目编码')
})

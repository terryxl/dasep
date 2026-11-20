/**
 * 业务表取数内核测试（`data/table-query.ts`）。
 *
 * ⚠️ 目录（连接器 / 表单 / 授权 / 契约）**生产侧来自真实表 + 已提交契约**，
 * 这里靠 `fixtures/business-catalog.fixture.ts` 装一份样本（demo 数据只存在于测试里）。
 *
 * 这一层是 **mock 与云端的唯一分界**：它错了，工具层只会把它忠实地转发给模型。
 * 重点覆盖四件容易静默写错的事：
 *   1. **坐标**：`table` = 工具名去掉能力后缀（不是 `businessId`）；
 *   2. **授权优先**：未授权 / 连接器被停用要在「有没有契约」之前判出来（否则错误码变成探针）；
 *   3. **字段裁剪**：`fields` 只收窄返回列、不影响 `total`；不存在的字段要报 `unknown_field`；
 *   4. **「前 N 条」有稳定语义**：无排序时主键升序（分页不会漂）。
 *
 * 行数据由契约**机械合成**（真实契约接上后换上游 `items`，见 `synthesizeRows` 注释）。
 *
 * 跑法：`node --test tests/table-query.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { TableQueryError, listTables, queryTable, resolveTable } from '../src/table-query.ts'
import { installTestApprovalCenter } from './approval-harness.ts'

// 先装测试目录（harness 内已 import fixture），再跑用例。
installTestApprovalCenter()

const BALANCE = 'yonyou-prod.subject-balance'
/** `synthesizeRows` 的固定行数（断言 total 用它，而不是某个具体业务值）。 */
const SYNTHETIC_TOTAL = 24

/** 断言抛出指定 code 的 TableQueryError（顺便证明不是别的异常）。 */
function throwsCode(fn: () => unknown, code: string): void {
    assert.throws(fn, (error: unknown) => {
        assert.ok(error instanceof TableQueryError, `应抛 TableQueryError，实际：${String(error)}`)
        assert.equal(error.code, code)
        return true
    })
}

test('坐标解析：table 是工具名去掉能力后缀，toolId 原值取自契约绑定', () => {
    const resolved = resolveTable(BALANCE)
    assert.equal(resolved.toolId, `${BALANCE}.list`)
    assert.equal(resolved.connectorId, 'yonyou-prod')
    assert.equal(resolved.title, '科目余额表')
    // 有契约 ⇒ viewId 是 ResourceSpec.id（不是 mcp: 占位）
    assert.ok(resolved.spec.id.startsWith('openapi:'), resolved.spec.id)
})

test('未知 / 空坐标 → unknown_table（含取数入口）', () => {
    throwsCode(() => queryTable('', {}), 'unknown_table')
    throwsCode(() => queryTable('nope.nothing', {}), 'unknown_table')
})

test('未授权的表 → unauthorized（在契约检查之前）', () => {
    // 财务报表在测试授权清单里没有条目（UNAUTHORIZED 集合）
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
    assert.equal(result.total, SYNTHETIC_TOTAL)
    assert.deepEqual(result.orderBy, { field: 'id', dir: 'asc' })
    assert.equal(result.hasMore, true)
    // 默认排序是主键升序 ⇒ 第一条是最小编号
    assert.equal(result.rows[0]?.id, 'MOCK-0001')
})

test('筛选：中文枚举标签与真实值等价（币种是人民币 ≡ CNY）', () => {
    const byLabel = queryTable(BALANCE, { filter: [{ field: 'currency', value: '人民币' }], limit: 200 })
    const byValue = queryTable(BALANCE, { filter: [{ field: 'currency', value: 'CNY' }], limit: 200 })
    assert.ok(byLabel.total > 0)
    assert.equal(byLabel.total, byValue.total)
    assert.deepEqual(byLabel.rows, byValue.rows)
})

test('筛选：多个条件是 AND；eq / ne / in / gte 都按值比较', () => {
    const all = queryTable(BALANCE, { limit: 200 }).total
    const borrow = queryTable(BALANCE, { filter: [{ field: 'direction', value: '借' }], limit: 200 })
    assert.ok(borrow.total > 0 && borrow.total < all, `命中条数应在 (0, ${all}) 之间，实际 ${borrow.total}`)

    const both = queryTable(BALANCE, {
        filter: [
            { field: 'direction', value: '借' },
            { field: 'currency', op: 'eq', value: 'CNY' },
        ],
        limit: 200,
    })
    assert.ok(both.total <= borrow.total)

    const notBorrow = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'ne', value: '借' }], limit: 200 })
    assert.equal(notBorrow.total, all - borrow.total)

    const inSet = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'in', value: ['借', '贷'] }], limit: 200 })
    assert.ok(inSet.total <= all)

    const contains = queryTable(BALANCE, { filter: [{ field: 'direction', op: 'contains', value: '借' }], limit: 200 })
    assert.equal(contains.total, borrow.total)

    // 比较类算子（合成值是 1000 起的大数 ⇒ 按阈值筛一定有结果 / 一定没结果）
    const bigLevel = queryTable(BALANCE, { filter: [{ field: 'level', op: 'gte', value: 2 }], limit: 200 })
    assert.equal(bigLevel.total, all)
})

test('不存在的字段：筛选 / 排序 / 列都报 unknown_field', () => {
    throwsCode(() => queryTable(BALANCE, { filter: [{ field: 'nope', value: 'x' }] }), 'unknown_field')
    throwsCode(() => queryTable(BALANCE, { orderBy: { field: 'nope' } }), 'unknown_field')
    throwsCode(() => queryTable(BALANCE, { fields: ['nope'] }), 'unknown_field')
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
    const result = queryTable(BALANCE, { orderBy: { field: 'endDebit', dir: 'desc' }, limit: 5 })
    assert.deepEqual(result.orderBy, { field: 'endDebit', dir: 'desc' })
    const values = result.rows.map((row) => Number(row.endDebit))
    assert.deepEqual(values, [...values].sort((a, b) => b - a))
})

test('分页：offset 跳过后面几行，尾页 hasMore 归 false', () => {
    const page2 = queryTable(BALANCE, { limit: 10, offset: 10 })
    assert.equal(page2.returned, 10)
    assert.equal(page2.hasMore, true)
    assert.equal(page2.rows[0]?.id, 'MOCK-0011')

    const last = queryTable(BALANCE, { limit: 10, offset: 20 })
    assert.equal(last.returned, SYNTHETIC_TOTAL - 20)
    assert.equal(last.hasMore, false)
    assert.equal(last.rows[0]?.id, 'MOCK-0021')
})

test('limit 被夹在 [1, 200]（防一次拉爆上下文）', () => {
    assert.equal(queryTable(BALANCE, { limit: 999 }).limit, 200)
    assert.equal(queryTable(BALANCE, { limit: 0 }).limit, 1)
})

test('fields 收窄只影响返回列，不影响 total', () => {
    const narrow = queryTable(BALANCE, { fields: ['id', 'subjectName'], limit: 2 })
    assert.deepEqual(narrow.columns.map((c) => c.field), ['id', 'subjectName'])
    assert.deepEqual(Object.keys(narrow.rows[0] ?? {}).sort(), ['id', 'subjectName'])
    assert.equal(narrow.total, SYNTHETIC_TOTAL)
})

test('返回 shape 与云端对齐：rows / columns(label) / total / hasMore / dataScope', () => {
    const result = queryTable(BALANCE, { limit: 1 })
    assert.equal(typeof result.total, 'number')
    assert.equal(typeof result.hasMore, 'boolean')
    assert.deepEqual(result.dataScope, { kind: 'all' })
    assert.deepEqual(Object.keys(result.columns[0] ?? {}).sort(), ['field', 'label', 'type'])
    assert.equal(result.columns[0]?.label, '科目编码')
})

test('结果必须是「无损 JSON」：不得带值为 undefined 的自有键（宿主会直接判 INVALID_TOOL_OUTPUT）', () => {
    // 2026-11-20 实报：`dasep_table_list` 每次返回 `value is not lossless JSON`。
    // 根因是 `dataScope` 在本地模式下是 undefined，却作为一个自有键写进了结果；
    // 宿主的 snapshotJsonValue() 见到 undefined 值就整份拒绝（JSON.stringify 会悄悄丢掉它，
    // 但校验发生在 stringify 之前）。
    const walk = (value: unknown, path: string): void => {
        if (value === null) return
        if (Array.isArray(value)) {
            value.forEach((item, i) => walk(item, `${path}[${i}]`))
            return
        }
        if (typeof value !== 'object') return
        assert.ok(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
            `${path} 必须是普通对象（类实例不是无损 JSON）：${String(Object.getPrototypeOf(value))}`)
        for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
            assert.notEqual(inner, undefined, `${path}.${key} 的值是 undefined（应整键省略）`)
            walk(inner, `${path}.${key}`)
        }
    }

    const result = queryTable(BALANCE, { limit: 2 })
    walk(result, 'result')
    // 没有 dataScope 时也不能出现这个键
    const keys = Object.keys(result)
    assert.ok(!keys.includes('dataScope') || result.dataScope !== undefined, 'dataScope 要么有值、要么整键省略')
})

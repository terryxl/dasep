/**
 * 写路径（`judgeTableWrite` / `updateRow` / `deleteRow`）—— 判定与执行两层各自可测。
 *
 * 这份测试盯的是**用户口径的两个 case**（2026-10-17）：
 * - case1「把这条数据的级次改成 2」：科目余额表有 `update` 能力 ⇒ 判定 `approve`（需审核）；
 * - case2「把这条数据删掉」：目录里没有 `delete` 能力 ⇒ 判定 `unauthorized`（直接拒绝）。
 *
 * ⚠️ 两者都**不特判表名**：分别是「写类自动 high risk 命中 r5」与「无条目 fail-closed」的
 * 自然结果。若哪天有人给科目余额表加了 delete 能力，case2 会变成 approve —— 那是配置变了，
 * 不是代码坏了（改这里的断言即可）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TableQueryError, deleteRow, judgeTableWrite, queryTable, updateRow, writableFieldsOf } from '../src/table-query.ts'
import { installTestApprovalCenter } from './approval-harness.ts'

// judgeTableWrite 的判定数据（授权 / 策略 / 目录）来自审批中枢注册表；装配测试中枢后再跑用例。
installTestApprovalCenter()

const BAL = 'yonyou-prod.subject-balance'

/** 取一行的当前值（全量查后按 id 找，避免依赖 `id` 是否可筛）。 */
function rowById(id: string): Record<string, unknown> | undefined {
    const all = queryTable(BAL, { limit: 200 })
    return all.rows.find((r) => r.id === id) as Record<string, unknown> | undefined
}

test('case1 判定：科目余额表 update → approve（命中 r5 高风险写）', () => {
    const d = judgeTableWrite(BAL, 'update')
    assert.equal(d.verdict.action, 'approve')
    assert.equal(d.toolId, 'yonyou-prod.subject-balance.update')
    // 策略来自 `config/business-approval.json`（编译后 L4 默认规则按 verb 命名）
    assert.equal(d.verdict.matchedRule?.ruleId, 'local-default-update')
    // 审核人来自规则（本地「自己审自己」= user:current），建单才能解析出 resolved
    assert.equal(d.verdict.rule?.approver?.resolve, 'user:current')
    assert.equal(d.risk, 'high')
})

test('case2 判定：科目余额表没有 delete 能力 → unauthorized（无条目 fail-closed，不建单）', () => {
    const d = judgeTableWrite(BAL, 'delete')
    assert.equal(d.verdict.action, 'unauthorized')
    assert.equal(d.toolId, 'yonyou-prod.subject-balance.delete')
    assert.equal(d.verdict.matchedRule, undefined)
})

test('未授权的表：写判定同样是 unauthorized（不泄露契约）', () => {
    const d = judgeTableWrite('yonyou-prod.finance-report', 'update')
    assert.equal(d.verdict.action, 'unauthorized')
})

test('可写字段只有 level（其余字段契约 readOnly）', () => {
    assert.deepEqual(writableFieldsOf(BAL).map((f) => f.name), ['level'])
})

/** 合成行的第一条（`synthesizeRows` 固定编号，见 table-query.ts）。 */
const ROW_ID = 'MOCK-0001'

test('执行：改 level 后同一副本里读得到新值（改完再查不是两份状态）', () => {
    const before = rowById(ROW_ID)
    assert.ok(before !== undefined, '第一行应当存在')
    const levelBefore = before.level

    const r = updateRow(BAL, ROW_ID, { level: 2 })
    assert.equal(r.id, ROW_ID)
    assert.deepEqual(r.changed, [{ field: 'level', label: '级次', before: levelBefore, after: 2 }])

    const after = rowById(ROW_ID)
    assert.equal(after?.level, 2)
    // 其余字段不受影响
    assert.equal(after?.subjectName, before.subjectName)
    assert.equal(after?.endDebit, before.endDebit)
})

test('执行：只读字段（subjectName）→ field_readonly，且数据没被改', () => {
    const before = rowById(ROW_ID)?.subjectName
    assert.throws(
        () => updateRow(BAL, ROW_ID, { subjectName: '现金' }),
        (e: unknown) => e instanceof TableQueryError && e.code === 'field_readonly',
    )
    assert.equal(rowById(ROW_ID)?.subjectName, before)
})

test('执行：未知字段 → unknown_field（不静默丢弃）', () => {
    assert.throws(
        () => updateRow(BAL, ROW_ID, { nope: 1 }),
        (e: unknown) => e instanceof TableQueryError && e.code === 'unknown_field',
    )
})

test('执行：值类型不符 → bad_value', () => {
    assert.throws(
        () => updateRow(BAL, ROW_ID, { level: '二级' }),
        (e: unknown) => e instanceof TableQueryError && e.code === 'bad_value',
    )
})

test('执行：空 patch → empty_patch', () => {
    assert.throws(
        () => updateRow(BAL, ROW_ID, {}),
        (e: unknown) => e instanceof TableQueryError && e.code === 'empty_patch',
    )
})

test('执行：找不到行 → row_not_found', () => {
    assert.throws(
        () => updateRow(BAL, 'NOPE', { level: 2 }),
        (e: unknown) => e instanceof TableQueryError && e.code === 'row_not_found',
    )
})

test('执行：契约里没有 delete 能力 → 数据层也拒（no_capability，与页面侧文案同一句）', () => {
    assert.throws(
        () => deleteRow(BAL, ROW_ID),
        (e: unknown) =>
            e instanceof TableQueryError &&
            e.code === 'no_capability' &&
            /该表单没有「删除」能力：契约里没有 delete 接口/.test(e.message),
    )
    // 数据没被动过
    assert.ok(rowById(ROW_ID) !== undefined)
})

test('执行：有 delete 能力的演示表，数据层能删（拦它的仍是授权，不是实现）', () => {
    // 凭证管理（契约里有 delete）：演示目录未标记真实系统 ⇒ 数据层可写
    const VOUCHER = 'yonyou-prod.voucher'
    const total = queryTable(VOUCHER, { limit: 200 }).total
    const row = queryTable(VOUCHER, { limit: 200 }).rows.find((r) => r.id === ROW_ID)
    assert.ok(row !== undefined)
    const r = deleteRow(VOUCHER, ROW_ID)
    assert.equal(r.id, ROW_ID)
    assert.equal(queryTable(VOUCHER, { limit: 200 }).total, total - 1)
})

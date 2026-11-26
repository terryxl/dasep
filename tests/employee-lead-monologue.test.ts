/**
 * Lead 过程独白过滤（isLeadProgressMonologue）纯函数测试。
 *
 * 背景：2026-11-26 群里只保留一个「接收信号」，Lead 在工具调用前的独白
 * （「我先看一下工作区/看板…」）改走 `<reasoning>` 推理链路，不进群正文。
 * 风险：这条规则一旦过宽，会把「我需要你补充数据」这类**正经回复**也吞进推理链路，
 * 真人在群里看不到管家要什么 → 任务卡住。本测试锁定两个方向：
 *   - 真独白：必须判 true（否则群里会被旁白刷屏）；
 *   - 提问/索要/结论：必须判 false（否则回复丢失）。
 *
 * 跑法：`node --test tests/employee-lead-monologue.test.ts`（需先编 backend dist）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLeadProgressMonologue } from '../dasep-modules/dasep-employee/backend/dist/employee-reply.js'

test('真独白：工具前的「我先看一下…」判 true（转推理链路）', () => {
    assert.equal(isLeadProgressMonologue('我先看一下团队工作区和现有任务看板。'), true)
    assert.equal(isLeadProgressMonologue('正在核查今天的采购单。'), true)
    assert.equal(isLeadProgressMonologue('准备整理这五项的交付物清单，稍后给结论。'), true)
    assert.equal(isLeadProgressMonologue('让我先读一下群里的历史记录。'), true)
})

test('提问：含问号一律不算独白（必须留在群正文）', () => {
    assert.equal(isLeadProgressMonologue('我来看下你给的菜单，③的交付物是要周报还是月报？'), false)
    assert.equal(isLeadProgressMonologue('先确认一下,⑤的商圈价格以哪个为准?'), false)
})

test('索要：需要用户补充数据时不算独白（否则任务卡住）', () => {
    assert.equal(isLeadProgressMonologue('我先确认一下：③的差评数据我拿不到，需要你提供门店账号。'), false)
    assert.equal(isLeadProgressMonologue('正在检查权限，请补充一下发布账号。'), false)
})

test('结论：已派/分工清单不算独白', () => {
    assert.equal(isLeadProgressMonologue('已完成分派：①菜单→菜单管理专员2。'), false)
    assert.equal(isLeadProgressMonologue('我先说明，五项已派完，分工如下。'), false)
})

test('边界：空串、超长、前缀不匹配都判 false', () => {
    assert.equal(isLeadProgressMonologue(''), false)
    assert.equal(isLeadProgressMonologue('   '), false)
    assert.equal(isLeadProgressMonologue('我在整理，可能需要 3 分钟。'), false)
    assert.equal(isLeadProgressMonologue('先'.repeat(200)), false)
})

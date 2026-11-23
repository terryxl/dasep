/**
 * 首页审批中心块 · 数据层映射（票据 → 卡片）。
 *
 * 为什么要单独测：这个块原来整段注册被注释、数据是 mock，所以「映射写错」不会有人发现；
 * 现在它挂在首页上、本地也真有单，映射错就是"卡片显示成别的动作/别的状态"。
 *
 * 跑法：`node --test tests/approval-center-data.test.ts`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { toPendingItem, toOutItem, type ApprovalTicket } from '../dasep-modules/dasep-business/frontend/blocks/approval-center/approval.data.ts'

const BASE: ApprovalTicket = {
    taskId: 'task-1',
    ticketCode: 'AP-0001',
    status: 'pending',
    toolName: 'yonyou-prod.subject-balance.update',
    risk: 'high',
    title: '修改科目余额表',
    businessId: '',
    systemId: 'yonyou-prod',
    systemName: '用友U8',
    askedAt: new Date('2026-11-20T09:30:00+08:00').getTime(),
}

test('待审卡片：标题 / 所属系统 / 时间 / 标签按 verb 走', () => {
    const item = toPendingItem(BASE)
    assert.equal(item.key, 'task-1')
    assert.equal(item.title, '修改科目余额表')
    assert.equal(item.who, '用友U8')
    assert.equal(item.time, '09:30')
    assert.equal(item.icon, 'pencil')
    assert.equal(item.tag?.type, 'write')
    assert.equal(item.tag?.text, '修改 · yonyou-prod.subject-balance')
    assert.equal(item.status, undefined, '待审卡片没有状态胶囊')
})

test('空标题时按动作 + 表名兜底，不显示空白', () => {
    const item = toPendingItem({ ...BASE, title: '', toolName: 'yonyou-prod.subject-balance.delete' })
    assert.equal(item.title, '删除「yonyou-prod.subject-balance」')
    assert.equal(item.icon, 'trash')
})

test('导出 → download 图标 + export 标签（配色与写操作区分）', () => {
    const item = toPendingItem({ ...BASE, toolName: 'yonyou-prod.voucher.export' })
    assert.equal(item.icon, 'download')
    assert.equal(item.tag?.type, 'export')
    assert.equal(item.tag?.text, '导出 · yonyou-prod.voucher')
})

test('我发起的：pending=待审批(wait)，已裁决=已结束(doing) 并带状态文案', () => {
    const wait = toOutItem(BASE)
    assert.equal(wait.status, 'wait')
    assert.equal(wait.statusText, '待审批')
    assert.match(wait.who, /用友U8 · 11-20 09:30/)

    const done = toOutItem({ ...BASE, status: 'approved' })
    assert.equal(done.status, 'doing')
    assert.equal(done.statusText, '已通过')

    const rejected = toOutItem({ ...BASE, status: 'rejected' })
    assert.equal(rejected.statusText, '已驳回')

    const expired = toOutItem({ ...BASE, status: 'expired' })
    assert.equal(expired.statusText, '已过期')
})

test('未知状态 / 未知 verb 不崩：原样透出、图标回落 db', () => {
    const item = toOutItem({ ...BASE, status: 'weird', toolName: 'jindie.whatever' })
    assert.equal(item.statusText, 'weird')
    assert.equal(item.status, 'doing')
    assert.equal(item.icon, 'db')
    assert.equal(item.tag?.text, '写操作 · jindie', '未知 verb 按"写操作"兜底，表名取去掉末段的部分')
})

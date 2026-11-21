/**
 * 审批中心「删除单据」回归（`dasep.business.approval/ticket/delete`）。
 *
 * 守住三件事：
 * 1. pending 单能被**彻底删除**（get 之后查不到，不是改个状态）；
 * 2. 重复删除幂等（ok=false，不抛错）；
 * 3. 删除只动单据表，不 publishResult（删掉的不是"裁决"，没有终态可下行）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalDispatchInput } from '@dasep-ai/common'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '@dasep-ai/storage'
import { createApprovalToolRegistry, setApprovalCenter, type ApprovalCenter } from '@dasep-ai/core'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'
import { businessApprovalChannelMethods } from '../src/approval/approval-channel.ts'
import './fixtures/business-catalog.fixture.ts'

function cleanup(dir: string): void {
    const nap = new Int32Array(new SharedArrayBuffer(4))
    for (let i = 0; i < 8; i += 1) {
        try {
            rmSync(dir, { recursive: true, force: true })
            return
        } catch {
            Atomics.wait(nap, 0, 0, 60)
        }
    }
}

test('ticket/delete：pending 单可彻底删除，重复删除幂等', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-delete-'))
    t.after(() => cleanup(dir))

    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    t.after(() => db.close())
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    setApprovalCenter({ store, registry: createApprovalToolRegistry() } as unknown as ApprovalCenter)
    t.after(() => setApprovalCenter(null))

    const input: ApprovalDispatchInput = {
        moduleId: 'dasep.business',
        toolId: 'dasep_table_update',
        subject: { kind: 'operation', toolId: 'dasep_table_update' },
        args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-DEL-1', patch: { level: 9 }, reason: '删除通道测试' },
        sessionId: 'sess-ticket-delete',
        callId: 'call-del-1',
        turnId: 'turn-del-1',
    }
    const dispatched = await businessDispatchHandler(input)
    assert.equal(dispatched.verdict, 'approve-required', '先建一张 pending 单')
    assert.ok(dispatched.taskId, '建单应返回 taskId')
    const taskId = dispatched.taskId!
    assert.ok(await store.get(taskId), '删前单据存在')

    const methods = businessApprovalChannelMethods() as unknown as Record<string, (a: unknown) => Promise<Record<string, unknown>>>
    const del = methods['ticket/delete']
    assert.ok(del !== undefined, '方法表里必须有 ticket/delete')

    const out = await del({ taskId })
    assert.equal(out.ok, true, '删除应成功')
    assert.equal(await store.get(taskId), undefined, '单据应从表里彻底消失（不是只改状态）')
    assert.equal((await store.listPending()).some((x) => x.taskId === taskId), false, '待审列表也不再出现')

    const again = await del({ taskId })
    assert.equal(again.ok, false, '重复删除返回 false（幂等，不抛错）')
    assert.match(String(again.error), /不存在/, '错误文案说明单据已不存在')

    const missingTaskId = await del({})
    assert.equal(missingTaskId.ok, false, '缺 taskId 直接拒绝')
})

test('ticket/delete：已裁决单也能删除，最近列表同步消失', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-ticket-del-settled-'))
    t.after(() => cleanup(dir))

    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    t.after(() => db.close())
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    setApprovalCenter({ store, registry: createApprovalToolRegistry() } as unknown as ApprovalCenter)
    t.after(() => setApprovalCenter(null))

    const input: ApprovalDispatchInput = {
        moduleId: 'dasep.business',
        toolId: 'dasep_table_update',
        subject: { kind: 'operation', toolId: 'dasep_table_update' },
        args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-DEL-2', patch: { level: 8 }, reason: '已决单删除测试' },
        sessionId: 'sess-ticket-del-settled',
        callId: 'call-del-2',
        turnId: 'turn-del-2',
    }
    const dispatched = await businessDispatchHandler(input)
    const taskId = dispatched.taskId!
    const methods = businessApprovalChannelMethods() as unknown as Record<string, (a: unknown) => Promise<Record<string, unknown>>>
    await methods['ticket/respond']({ taskId, approve: false, by: 'role:admin' })
    assert.equal((await store.get(taskId))?.status, 'rejected', '单据先进入终态')

    assert.equal((await store.listRecent(10)).some((x) => x.taskId === taskId), true, '删前最近列表能看到')
    const out = await methods['ticket/delete']({ taskId })
    assert.equal(out.ok, true, '已决单同样可删')
    assert.equal(await store.get(taskId), undefined, '单据已彻底删除')
    assert.equal((await store.listRecent(10)).some((x) => x.taskId === taskId), false, '最近列表同步消失')
})

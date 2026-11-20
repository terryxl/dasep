/**
 * 「驳回后重新提交」回归（2026-11-20 用户实报）：
 *
 * 现场：改一行 → 保存 → 提示「已提交审核（单号 AP-…）」，但任务中心里**没有这张单**。
 * 根因：幂等键 = hash(subject + 参数摘要 + 归属主体)，不含提交次数；唯一索引压在
 * `idempotency_key` 上。于是「上一张同内容的单已被驳回」时，第二次提交 INSERT 冲突 →
 * 走"复用原单号"分支 → 界面报的是**已驳回**的旧单号，而 `approval/ticket-list`（只列待审）
 * 自然是空的。
 *
 * 正确语义（本测试守住）：
 * - 已有**待审中**单 → 复用同一张（防重复建单、跨会话一致）；
 * - 已有**终态**单（驳回/过期/已消费）→ 这是新的提交，必须另开一张（新单号、新幂等键），
 *   用户才等得到能审的单。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalDispatchInput } from '@dasep-ai/common'
import { createAppDbAt, createApprovalTaskStore, ensureApprovalTaskSchema } from '@dasep-ai/storage'
import { createApprovalToolRegistry, setApprovalCenter, type ApprovalCenter, type ApprovalToolRegistration } from '@dasep-ai/core'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'
import { buildBusinessWriteRegistrations } from '../src/approval/register.ts'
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

async function harness(t: { after: (fn: () => void) => void }) {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-resubmit-'))
    t.after(() => cleanup(dir))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)
    const registry = createApprovalToolRegistry()
    for (const reg of buildBusinessWriteRegistrations()) registry.register(reg as ApprovalToolRegistration)
    setApprovalCenter({ store, registry } as unknown as ApprovalCenter)
    return { db, store }
}

const INPUT: ApprovalDispatchInput = {
    moduleId: 'dasep.business',
    toolId: 'dasep_table_update',
    subject: { kind: 'operation', toolId: 'dasep_table_update' },
    args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001', patch: { level: 2 }, reason: '用户要求把 level 改成 2' },
    sessionId: 'sess-resubmit',
    callId: 'call-1',
    turnId: 'turn-1',
}

test('驳回后同一内容重新提交：必须新开一张待审单（不是复用已驳回的旧单号）', async (t) => {
    const { db, store } = await harness(t)

    const first = await businessDispatchHandler(INPUT)
    assert.equal(first.verdict, 'approve-required', '首次提交需审核')
    const firstTask = await store.get(first.taskId!)
    assert.ok(firstTask !== undefined)

    // 模拟审批人驳回（终态）
    const rejected = await store.updateStatus(first.taskId!, { status: 'rejected' }, firstTask!.revision)
    assert.equal(rejected, true, '驳回状态应写入')
    assert.equal((await store.listPending()).length, 0, '驳回后待审为空')

    // 同内容再提交一次
    const second = await businessDispatchHandler({ ...INPUT, callId: 'call-2' })
    assert.equal(second.verdict, 'approve-required', '重新提交仍需审核')
    assert.notEqual(second.taskId, first.taskId, '必须是一张新单（旧单已是终态）')
    assert.notEqual(second.ticketCode, first.ticketCode, '必须给出新单号')
    assert.match(String(second.reason), /重新提交|新单号/, '文案要说清"另开了一张"')

    const pending = await store.listPending()
    assert.equal(pending.length, 1, '任务中心必须有这张可审的新单')
    assert.equal(pending[0]!.taskId, second.taskId)

    // 待审中的同一内容再提交：复用同一张，不重复建单
    const third = await businessDispatchHandler({ ...INPUT, callId: 'call-3' })
    assert.equal(third.taskId, second.taskId, '待审中必须复用同一张单')
    assert.equal((await store.listPending()).length, 1, '不允许重复建单')
    assert.match(String(third.reason), /已有一张待审单/, '文案要说明"没有另建单"')

    await db.close()
})

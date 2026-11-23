/**
 * 「同一行多次修改」：待审单内容被最新一次提交**覆盖**（2026-11-23 用户口径）。
 *
 * ## 现场
 *
 * 改一行 → 保存（单 A，内容 1111）→ 再改 → 保存（单 B，内容 1111000）→ …
 * 用户实报"按第一次修改的内容落库"：因为旧实现每次保存都**另建一张单**，
 * 每张单的 `args` 是提交时刻的快照，批准执行按单进行 ——
 * 先批早单就落旧内容，后批再覆盖，甚至可能用过期快照盖掉新内容。
 *
 * ## 口径（用户拍板）
 *
 * - 同一行（同表 + 同 id + 同操作）已有**待审单** ⇒ 新内容**覆盖**该单，单号不变、不另建；
 * - 覆盖后 `revision+1`（旧 revision 的裁决立刻失效，避免批到被覆盖前的快照）；
 * - 只对 `pending` 生效：已裁决 / 已过期 ⇒ 回落到"另建一张单"（否则用户永远等不到能审的单）。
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
    const dir = mkdtempSync(join(tmpdir(), 'dasep-supersede-'))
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

/** 同一行的修改：只有 patch 内容不同（= 用户又改了一次）。 */
function inputOf(patch: Record<string, unknown>, callId: string): ApprovalDispatchInput {
    return {
        moduleId: 'dasep.business',
        toolId: 'dasep_table_update',
        subject: { kind: 'operation', toolId: 'dasep_table_update' },
        args: { table: 'yonyou-prod.subject-balance', id: 'MOCK-0001', patch, reason: '页面操作' },
        sessionId: 'sess-supersede',
        callId,
    }
}

test('同一行改第二次：覆盖同一张待审单，内容变成最新一次', async (t) => {
    const { db, store } = await harness(t)

    const first = await businessDispatchHandler(inputOf({ level: 1 }, 'c1'))
    assert.equal(first.verdict, 'approve-required')
    const firstTask = (await store.get(first.taskId!))!

    const second = await businessDispatchHandler(inputOf({ level: 2 }, 'c2'))
    assert.equal(second.verdict, 'approve-required')
    assert.equal(second.taskId, first.taskId, '同一行必须复用同一张单（不另建）')
    assert.equal(second.ticketCode, first.ticketCode, '单号不变')
    assert.match(String(second.reason), /已更新待审单内容|覆盖/, '文案要说清"更新了同一张单"')

    assert.equal((await store.listPending()).length, 1, '待审始终只有一张')

    const after = (await store.get(first.taskId!))!
    const args = after.args as { patch?: Record<string, unknown> }
    assert.deepEqual(args.patch, { level: 2 }, '落库的快照必须是最新内容')
    assert.ok(after.revision > firstTask.revision, '覆盖后 revision 必须前进（旧裁决失效）')
    assert.equal(after.ticketCode, firstTask.ticketCode)

    await db.close()
})

test('被覆盖前的 revision 不能再裁决（乐观锁挡住旧快照）', async (t) => {
    const { db, store } = await harness(t)
    const first = await businessDispatchHandler(inputOf({ level: 1 }, 'c1'))
    const revisionAtSubmit = (await store.get(first.taskId!))!.revision

    await businessDispatchHandler(inputOf({ level: 9 }, 'c2'))

    const stale = await store.updateStatus(first.taskId!, { status: 'approved' }, revisionAtSubmit)
    assert.equal(stale, false, '拿覆盖前的 revision 审批必须失败')

    const fresh = (await store.get(first.taskId!))!
    assert.equal(await store.updateStatus(first.taskId!, { status: 'approved' }, fresh.revision), true, '用最新 revision 才能批')
    await db.close()
})

test('待审单已裁决后再改同一行：另开新单（旧单不再可批）', async (t) => {
    const { db, store } = await harness(t)
    const first = await businessDispatchHandler(inputOf({ level: 1 }, 'c1'))
    const task = (await store.get(first.taskId!))!
    assert.equal(await store.updateStatus(first.taskId!, { status: 'rejected' }, task.revision), true)

    const second = await businessDispatchHandler(inputOf({ level: 2 }, 'c2'))
    assert.equal(second.verdict, 'approve-required')
    assert.notEqual(second.taskId, first.taskId, '旧单已终态 ⇒ 必须新开一张')
    assert.equal((await store.listPending()).length, 1)
    await db.close()
})

/**
 * ★ 2026-11-23 线上实报：`UNIQUE constraint failed: dasep_approval_task.idempotency_key`。
 *
 * 现场：同一行已有一张 pending 单，用户又改了一次并保存 → 报"修改失败"。
 * 根因：覆盖时把 `idempotency_key` 改写成本次算出的**原始键**，而该键早已被同一行的
 * 历史单占着（建单路径靠 `#g<代次>` 绕开，覆盖路径漏了）。
 *
 * 本测试复现该形态：内容 A 建单 → 驳回（占住键 A）→ 内容 B 建单（pending）→
 * 再改回内容 A（与 pending 的 B 不同、但键 A 已存在）⇒ 必须成功覆盖，不能抛。
 */
test('覆盖时原键已被历史单占用：照常覆盖内容，不撞唯一索引', async (t) => {
    const { db, store } = await harness(t)

    const first = await businessDispatchHandler(inputOf({ level: 1 }, 'c1'))
    const firstTask = (await store.get(first.taskId!))!
    assert.equal(await store.updateStatus(first.taskId!, { status: 'rejected' }, firstTask.revision), true)

    const second = await businessDispatchHandler(inputOf({ level: 2 }, 'c2'))
    assert.equal(second.verdict, 'approve-required')
    assert.notEqual(second.taskId, first.taskId)

    // 再改回第一次的内容：键与「被驳回的那张」相同 ⇒ 旧实现这里会抛 UNIQUE
    const third = await businessDispatchHandler(inputOf({ level: 1 }, 'c3'))
    assert.equal(third.verdict, 'approve-required')
    assert.equal(third.taskId, second.taskId, '必须覆盖第二张待审单，而不是报错/另建')
    assert.equal((await store.listPending()).length, 1, '仍然只有一张待审单')

    const after = (await store.get(second.taskId!))!
    const args = after.args as { patch?: Record<string, unknown> }
    assert.deepEqual(args.patch, { level: 1 }, '快照是最新一次的内容')
    await db.close()
})

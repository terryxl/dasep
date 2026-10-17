/**
 * 审批「通过后自动执行」的单测（`dasep-common/permission-approval/effect-runner.ts`）。
 *
 * 场景数据来自 `data/approval-scenarios.ts`（测试数据只放 `data/`，不散在测试里）。
 * 这里不碰 sqlite / 真实工具：store 与执行器都是假的，只验**判定逻辑**
 * （该不该执行、执行完有没有标记消费、失败时单据还能不能救回来）。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { parseWriteToolName, runApprovedEffect, writeIntentOf } from 'dasep-common'
import type { ApprovalTask, IApprovalTaskStore } from 'dasep-common'
import {
    APPROVAL_SCENARIO_ROW_ID,
    APPROVAL_SCENARIO_TABLE,
    WRITE_APPROVAL_SCENARIOS,
} from '../data/approval-scenarios.ts'
import type { WriteApprovalScenario } from '../data/approval-scenarios.ts'

/** 按场景造一张单据（只填判定需要的字段，其余给稳定值）。 */
function taskOf(scenario: WriteApprovalScenario): ApprovalTask {
    return {
        taskId: 'task-test-1',
        ticketCode: 'AP-20261017-0001',
        tenantId: 'local',
        subject: { kind: 'operation', toolId: scenario.toolName },
        sessionId: 'sess-1',
        toolName: scenario.toolName,
        askedAt: 0,
        taskKind: 'operation.invoke',
        risk: 'high',
        status: scenario.status,
        revision: 1,
        idempotencyKey: 'idem-1',
        expiresAt: new Date(0).toISOString(),
        ...(scenario.args === undefined ? {} : { args: scenario.args }),
        ...(scenario.status === 'approved'
            ? {
                decision: {
                    by: 'local',
                    at: new Date(0).toISOString(),
                    outcome: 'approved' as const,
                    source: 'local',
                },
            }
            : {}),
        ...(scenario.consumed === true ? { consumedAt: new Date(0).toISOString() } : {}),
    }
}

/** 假 store：只记录 `markConsumed` 被调过几次，其余方法给空实现。 */
function fakeStore(task: ApprovalTask | undefined): { store: IApprovalTaskStore; consumed: string[] } {
    const consumed: string[] = []
    const store: IApprovalTaskStore = {
        insert: async () => ({ ok: true }),
        listBySession: async () => [],
        listPending: async () => [],
        get: async () => task,
        findLive: async () => undefined,
        updateStatus: async () => true,
        markConsumed: async (taskId: string) => {
            consumed.push(taskId)
            return true
        },
    }
    return { store, consumed }
}

for (const scenario of WRITE_APPROVAL_SCENARIOS) {
    test(`自动执行：${scenario.name}`, async () => {
        const { store, consumed } = fakeStore(taskOf(scenario))
        let calls = 0
        const result = await runApprovedEffect({
            taskId: 'task-test-1',
            store,
            execute: async () => {
                calls += 1
                return '已自动执行审批：科目余额表（id=1001）级次 1 → 2'
            },
        })

        assert.equal(calls, scenario.expectExecuteCalls, '执行器调用次数')
        assert.equal(consumed.length, scenario.expectConsumed ? 1 : 0, '是否标记消费')
        assert.equal(result.ok, scenario.expectOk, `ok 期望 ${scenario.expectOk}，实际 ${result.ok}（${result.message}）`)
        assert.equal(result.executed, scenario.expectExecuteCalls > 0, 'executed 应与调用次数一致')
        assert.ok(result.message.length > 0, '必须有一句人能看懂的结果')
    })
}

test('执行抛错 → 不消费（单据还能救回来）', async () => {
    const scenario = WRITE_APPROVAL_SCENARIOS[0]
    assert.ok(scenario !== undefined)
    const { store, consumed } = fakeStore(taskOf(scenario))
    const result = await runApprovedEffect({
        taskId: 'task-test-1',
        store,
        execute: async () => {
            throw new Error('按「id」=「1001」找不到这一行')
        },
    })
    assert.equal(result.ok, false)
    assert.equal(result.executed, false)
    assert.equal(consumed.length, 0, '执行失败不能标记消费')
    assert.match(result.message, /执行失败/)
    assert.match(result.message, /找不到这一行/)
})

test('单据不存在 → 明确报错（不静默成功）', async () => {
    const { store } = fakeStore(undefined)
    const result = await runApprovedEffect({ taskId: 'nope', store, execute: async () => 'x' })
    assert.equal(result.ok, false)
    assert.equal(result.executed, false)
    assert.match(result.message, /不存在/)
})

test('工具名解析：只有 update / delete 是可自动执行的写操作', () => {
    assert.deepEqual(parseWriteToolName(`${APPROVAL_SCENARIO_TABLE}.update`), {
        table: APPROVAL_SCENARIO_TABLE,
        op: 'update',
    })
    assert.deepEqual(parseWriteToolName(`${APPROVAL_SCENARIO_TABLE}.delete`), {
        table: APPROVAL_SCENARIO_TABLE,
        op: 'delete',
    })
    assert.equal(parseWriteToolName(`${APPROVAL_SCENARIO_TABLE}.list`), undefined)
    assert.equal(parseWriteToolName(`${APPROVAL_SCENARIO_TABLE}.export`), undefined)
    assert.equal(parseWriteToolName('update'), undefined)
    assert.equal(parseWriteToolName(''), undefined)
})

test('意图还原：入参里的 table 优先（同 connector 多张表时不能只靠工具名）', () => {
    const task = taskOf(WRITE_APPROVAL_SCENARIOS[0] as WriteApprovalScenario)
    const intent = writeIntentOf(task)
    assert.ok(intent !== undefined)
    assert.equal(intent.table, APPROVAL_SCENARIO_TABLE)
    assert.equal(intent.id, APPROVAL_SCENARIO_ROW_ID)
    assert.deepEqual(intent.patch, { level: 2 })
})

test('意图还原：update 缺 patch / 缺主键 → undefined（不猜）', () => {
    const base = taskOf(WRITE_APPROVAL_SCENARIOS[0] as WriteApprovalScenario)
    assert.equal(writeIntentOf({ ...base, args: { table: APPROVAL_SCENARIO_TABLE, id: '1001' } }), undefined)
    assert.equal(writeIntentOf({ ...base, args: { table: APPROVAL_SCENARIO_TABLE, patch: { level: 2 } } }), undefined)
})

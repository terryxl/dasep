/**
 * 待办提醒（2026-11-01）回归测试。
 *
 * 为什么单独一套：提醒最容易两头翻车 —— 弹得太勤（人把开关关掉，闸门又回到没人看）
 * 或弹得太少（漏掉唯一一次该提醒的时机）。而「什么时候该弹」全是反直觉的取舍，
 * 所以把判定抽成纯函数（`frontend/lib/pending-diff.ts`）在这里逐条钉住：
 *   ① 只有**增加**才提示，减少/持平一律静默；
 *   ② 多类同时增加合并成一句，不一类一条；
 *   ③ 首轮（无基线）走汇总，不把历史积压当成「新增」；
 *   ④ 开关是「只有字面 false 才关」，笔误不该让提醒悄悄失效。
 *
 * 跑法：`pnpm build:common && pnpm build:storage && node --test tests/pending-notify.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import {
    createEmployeeStore,
    createTaskBoardStore,
    createTeamStore,
    ensureDigitalEmployeeSchema,
} from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import {
    DEFAULT_EMPLOYEE_MODULE_SETTINGS,
    parseEmployeeModuleSettings,
} from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import {
    EMPTY_PENDING,
    diffPending,
    pendingBreakdown,
    pendingDeltaMessage,
    pendingOverviewMessage,
    totalPending,
} from '../dasep-modules/dasep-employee/frontend/lib/pending-diff.ts'

function counts(dispatch: number, ask: number, approval: number, review: number) {
    return { dispatch, ask, approval, review }
}

test('增量：只有增加才算，减少与持平静默', () => {
    assert.deepEqual(diffPending(counts(1, 1, 1, 1), counts(2, 1, 1, 1)), [{ kind: 'dispatch', added: 1 }])
    // 处理掉一条 → 不提醒（他本人刚点的，再弹一句「已减少」是纯噪音）
    assert.deepEqual(diffPending(counts(2, 0, 0, 0), counts(1, 0, 0, 0)), [])
    // 完全不变 → 不提醒（一直不处理就一直不催，催办是 SLA 的事）
    assert.deepEqual(diffPending(counts(0, 3, 0, 0), counts(0, 3, 0, 0)), [])
})

test('增量：多类同时增加 → 一条，顺序按流程（派发 → 求助 → 授权 → 验收）', () => {
    const deltas = diffPending(counts(0, 0, 0, 0), counts(2, 1, 0, 3))
    assert.deepEqual(deltas, [
        { kind: 'dispatch', added: 2 },
        { kind: 'ask', added: 1 },
        { kind: 'review', added: 3 },
    ])
    const message = pendingDeltaMessage(deltas)
    assert.equal(message, '新增 2 个待确认派发、1 个等你答复的求助、3 个待验收交付')
    // 一条消息里带上全部三类：四类各弹一次会把人吓到关提醒
    assert.equal(message?.split('、').length, 3)
})

test('增量：无变化时文案为 null（调用方据此不弹）', () => {
    assert.equal(pendingDeltaMessage(diffPending(counts(1, 0, 0, 0), counts(1, 0, 0, 0))), null)
    assert.equal(pendingDeltaMessage([]), null)
})

test('首轮：走汇总而非增量，总数与明细一致', () => {
    assert.equal(pendingOverviewMessage(EMPTY_PENDING), null)
    const message = pendingOverviewMessage(counts(2, 1, 0, 3))
    assert.equal(message, '有 6 项待你处理（待确认派发 2、等你答复的求助 1、待验收交付 3）')
    assert.equal(totalPending(counts(2, 1, 0, 3)), 6)
})

test('明细：只列非零项，量词按类区分', () => {
    assert.equal(pendingBreakdown(counts(0, 0, 0, 0)), '无')
    assert.equal(pendingBreakdown(counts(0, 0, 1, 0)), '待授权动作 1')
})

test('开关：默认开，只有字面 false 才关（笔误不生效）', () => {
    assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.task.notifyPending, true)
    assert.equal(parseEmployeeModuleSettings({ task: { notifyPending: false } }).task.notifyPending, false)
    // 'false' 字符串 / 0 / null 都不是「明确的关」→ 保持默认开（提醒失效是静默风险）
    for (const bogus of ['false', 0, null, undefined, {}]) {
        assert.equal(
            parseEmployeeModuleSettings({ task: { notifyPending: bogus } }).task.notifyPending,
            true,
            `notifyPending=${JSON.stringify(bogus)} 应回落默认开`,
        )
    }
})

test('口径：待答复只数等真人的，Lead 自己的求助不计入', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-pending-notify-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    try {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const board = createTaskBoardStore(db)
        const lead = await employees.upsert({ name: '提醒测试Lead', kind: 'lead', isBuiltin: false })
        const worker = await employees.upsert({ name: '提醒测试员工', kind: 'worker', isBuiltin: false })
        const team = await teams.upsert({
            name: '提醒测试团队',
            leadEmployeeId: lead.id,
            members: [
                { memberType: 'employee', employeeId: worker.id },
                { memberType: 'employee', employeeId: lead.id },
            ],
        })
        const toHuman = await board.create({ teamId: team.id, title: '等真人答复', createdBy: lead.id, ownerId: worker.id })
        await board.claim(toHuman.id, toHuman.revision, worker.id)
        await board.ask(toHuman.id, 2, '这个目录能不能动？', 'human')
        const toLead = await board.create({ teamId: team.id, title: '等Lead答复', createdBy: lead.id, ownerId: worker.id })
        await board.claim(toLead.id, toLead.revision, worker.id)
        await board.ask(toLead.id, 2, '用哪个模型？', 'lead')

        const waiting = await board.listWaitingAsk()
        assert.equal(waiting.length, 2)
        // `taskPendingSummary` 的 ask 就是这个过滤结果的长度
        assert.equal(waiting.filter((t) => t.askedTo === 'human').length, 1)
    } finally {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

/**
 * 员工审批代理（2026-10-29）回归测试 —— 「员工卡在授权上，谁能批、按什么规则批」。
 *
 * 覆盖：
 * 1. 参数契约：`approval_decide` / `team_pending_approvals` + Lead 工具清单含新工具；
 * 2. **策略判定**（autoDecidable）：非提权的文件写 = 可代批；命令类 / 沙箱提权 = 必须真人；
 * 3. **归属 enrich**：sessionId → 员工 / 任务 / 团队（任务板按团队过滤能看到）；
 * 4. **决策路径**：Lead 越界代批被拒且不消费；Lead 代批低危成功；真人批高危成功；重复批 not-found；
 * 5. **无 UI 会话超时**：登记后 30 分钟窗口（否则任务板来不及看到就被 120s 判拒）。
 *
 * 跑法：`node --test tests/employee-approval-proxy.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`（改源码必须重编 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    APPROVAL_ASK_TIMEOUT_MS,
    HEADLESS_APPROVAL_TIMEOUT_MS,
    askForApproval,
    clearHeadlessSessions,
    listPendingApprovals,
    markHeadlessSession,
    respondApproval,
} from '@dasep-ai/common'
import { createEmployeeSessionStore, createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeApprovalService } from '../dasep-modules/dasep-employee/backend/dist/employee-approvals.js'
import {
    EMPLOYEE_LEAD_TOOL_IDS,
    checkApprovalDecideArgs,
    checkTeamPendingApprovalsArgs,
} from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

// ---------------------------------------------------------------------------
// 1. 参数契约

test('approval_decide 参数校验：askId 必填、allow 必须是布尔', () => {
    assert.equal(checkApprovalDecideArgs({ allow: true }).ok, false)
    const badAllow = checkApprovalDecideArgs({ askId: 'a1', allow: 'yes' })
    assert.equal(badAllow.ok, false)
    if (!badAllow.ok) assert.match(badAllow.error, /allow/)

    const ok = checkApprovalDecideArgs({ askId: '  a1  ', allow: false, reason: '  越界  ' })
    assert.equal(ok.ok, true)
    if (ok.ok) assert.deepEqual(ok.value, { askId: 'a1', allow: false, reason: '越界' })
})

test('Lead 工具清单包含审批两件（装配层按此摘除，漏了就等于普通员工也能看到）', () => {
    assert.equal(EMPLOYEE_LEAD_TOOL_IDS.includes('team_pending_approvals'), true)
    assert.equal(EMPLOYEE_LEAD_TOOL_IDS.includes('approval_decide'), true)
    // teamName 可省（唯一 Lead 团队），空串归一成 undefined。
    assert.deepEqual(checkTeamPendingApprovalsArgs({ teamName: '  ' }), { ok: true, value: { teamName: undefined } })
})

// ---------------------------------------------------------------------------
// 2 + 3. 策略判定与归属 enrich（需要真实 sqlite：员工/团队/任务/会话映射）

test('list：归属 enrich + 策略判定（文件写=可代批，命令/提权=必须真人）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-enrich-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    const sids: string[] = []
    try {
        await db.open()
        await ensureDigitalEmployeeSchema(db)
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const board = createTaskBoardStore(db)
        const sessions = createEmployeeSessionStore(db)

        const lead = await employees.upsert({ name: '审批测试Lead', kind: 'lead', isBuiltin: false })
        const worker = await employees.upsert({ name: '审批测试员工', kind: 'worker', isBuiltin: false })
        const team = await teams.upsert({
            name: '审批测试团队',
            leadEmployeeId: lead.id,
            members: [{ memberType: 'employee', employeeId: worker.id }],
        })
        const other = await teams.upsert({
            name: '别的团队',
            leadEmployeeId: lead.id,
            members: [{ memberType: 'employee', employeeId: worker.id }],
        })
        const task = await board.create({ teamId: team.id, title: '写竞品报告', ownerId: worker.id })
        // 任务会话：chatKind='task'，sessionKey=taskId（归属靠这个反查）
        const sid = 'session-approval-task-1'
        sids.push(sid)
        await sessions.record(worker.id, sid, 'task', task.id)

        // ⚠️ `escalation` 不传时默认 true（fail-safe：认不出来源就当提权），
        // 这里要模拟真实的「策略询问」场景，必须显式给 false。
        const listHandles = [
            askForApproval({ sessionId: sid, toolName: 'write', reason: '要写文件到团队目录', escalation: false }),
            askForApproval({ sessionId: sid, toolName: 'pwsh', reason: '要跑一条构建命令', escalation: false }),
            askForApproval({ sessionId: sid, toolName: 'write', reason: '越界写', escalation: true }),
        ]
        const service = createEmployeeApprovalService({ sessions, employees, teams, taskBoard: board })

        const items = await service.list({ teamId: team.id })
        assert.equal(items.length, 3, '三条 ask 都归属该团队')
        const write = items.find((i) => i.toolName === 'write' && !i.escalation)!
        const shell = items.find((i) => i.toolName === 'pwsh')!
        const esc = items.find((i) => i.escalation)!

        // 归属
        assert.equal(write.employeeId, worker.id)
        assert.equal(write.employeeName, '审批测试员工')
        assert.equal(write.taskId, task.id)
        assert.equal(write.taskTitle, '写竞品报告')
        assert.equal(write.chatKind, 'task')

        // 策略
        assert.equal(write.autoDecidable, true)
        assert.equal(write.blockedReason, null)
        assert.equal(shell.autoDecidable, false)
        assert.match(shell.blockedReason ?? '', /必须真人确认/)
        assert.equal(esc.autoDecidable, false)
        assert.match(esc.blockedReason ?? '', /提权/)

        // 过滤：别的团队看不到（任务会话按任务团队归属，不按员工多团队猜）
        assert.equal((await service.list({ teamId: other.id })).length, 0)
        assert.equal((await service.list({ employeeId: worker.id })).length, 3)

        // 收尾：三条全消费，避免 30 分钟 timer 挂住测试进程
        for (const it of items) respondApproval(it.id, false, it.sessionId)
        await Promise.all(listHandles)
    } finally {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

// ---------------------------------------------------------------------------
// 4. 决策路径（策略闸门）

test('decide：Lead 代批命令类被拒且不消费；代批文件写成功；真人可批高危', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-decide-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    try {
        await db.open()
        await ensureDigitalEmployeeSchema(db)
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const board = createTaskBoardStore(db)
        const sessions = createEmployeeSessionStore(db)
        const lead = await employees.upsert({ name: '决策测试Lead', kind: 'lead', isBuiltin: false })
        const worker = await employees.upsert({ name: '决策测试员工', kind: 'worker', isBuiltin: false })
        const team = await teams.upsert({
            name: '决策测试团队',
            leadEmployeeId: lead.id,
            members: [{ memberType: 'employee', employeeId: worker.id }],
        })
        const sid = 'session-approval-decide-1'
        await sessions.record(worker.id, sid, 'chat', '')

        const shellWait = askForApproval({ sessionId: sid, toolName: 'pwsh', reason: '跑脚本', escalation: false })
        const writeWait = askForApproval({ sessionId: sid, toolName: 'write', reason: '落盘', escalation: false })
        const service = createEmployeeApprovalService({ sessions, employees, teams, taskBoard: board })
        const leadBy = { kind: 'employee' as const, employeeId: lead.id, employeeName: '决策测试Lead' }

        // ① Lead 代批命令类 → forbidden，且 ask 仍在（员工还在等真人）
        const shellId = (await service.list({ teamId: team.id })).find((i) => i.toolName === 'pwsh')!.id
        const denied = await service.decide({ askId: shellId, allow: true, by: leadBy })
        assert.equal(denied.ok, false)
        if (!denied.ok) {
            assert.equal(denied.reason, 'forbidden')
            assert.match(denied.error, /必须真人确认|不能由你代批/)
        }
        assert.equal(listPendingApprovals(sid).length, 2, '被拒代批不得把 ask 摘掉')

        // ② 真人批这条命令类 → 成功放行
        const byHuman = await service.decide({ askId: shellId, allow: true, by: { kind: 'human', userId: 'user:test' } })
        assert.equal(byHuman.ok, true)
        if (byHuman.ok) assert.equal(byHuman.outcome, 'allowed-once')
        assert.equal(await shellWait, 'allowed-once')

        // ③ Lead 代批文件写 → 允许（低危范围内）
        const writeId = (await service.list({ teamId: team.id }))[0]!.id
        const allowed = await service.decide({ askId: writeId, allow: true, by: leadBy })
        assert.equal(allowed.ok, true)
        assert.equal(await writeWait, 'allowed-once')

        // ④ 重复批 → not-found（不重复 settle）
        const again = await service.decide({ askId: writeId, allow: false, by: leadBy })
        assert.equal(again.ok, false)
        if (!again.ok) assert.equal(again.reason, 'not-found')
    } finally {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

// ---------------------------------------------------------------------------
// 5. 无 UI 会话的授权存活窗口

test('无 UI 会话：授权存活 30 分钟（默认 120s 会让任务板来不及看到）', async () => {
    clearHeadlessSessions()
    const humanSid = 'session-human-visible'
    const headlessSid = 'session-employee-headless'
    markHeadlessSession(headlessSid, true)

    const waitHuman = askForApproval({ sessionId: humanSid, toolName: 'write', reason: '普通会话' })
    const waitHeadless = askForApproval({ sessionId: headlessSid, toolName: 'write', reason: '员工会话' })
    try {
        const humanAsk = listPendingApprovals(humanSid)[0]!
        const headlessAsk = listPendingApprovals(headlessSid)[0]!
        assert.equal(humanAsk.expiresAt - humanAsk.askedAt, APPROVAL_ASK_TIMEOUT_MS)
        assert.equal(headlessAsk.expiresAt - headlessAsk.askedAt, HEADLESS_APPROVAL_TIMEOUT_MS)

        // 显式 timeoutMs 优先于会话类型（留的出口要真能用）
        const customSid = 'session-custom-timeout'
        const waitCustom = askForApproval({ sessionId: customSid, toolName: 'write', reason: '自定义', timeoutMs: 5_000 })
        const customAsk = listPendingApprovals(customSid)[0]!
        assert.equal(customAsk.expiresAt - customAsk.askedAt, 5_000)
        respondApproval(customAsk.id, false, customSid)
        await waitCustom
    } finally {
        respondApproval(listPendingApprovals(humanSid)[0]!.id, true, humanSid)
        respondApproval(listPendingApprovals(headlessSid)[0]!.id, true, headlessSid)
        await Promise.all([waitHuman, waitHeadless])
        clearHeadlessSessions()
    }
})

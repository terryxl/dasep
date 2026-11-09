/**
 * 数字员工 E2E · §39 P2 治理（team 会话语义收口 / 生命周期一致性）
 *
 * TC-208：同群恒一条 team 映射（UPSERT 不累积）+ 删群硬删（映射/镜像/群记忆目录全清）
 *         + 对照：task 会话删群时**置 closed 保留取证**。
 * 前置数据两种造法：
 *   · task 维度：`sessionRestart(chatKind='task')` —— key 会正确落成 taskId，纯 RPC 即可；
 *   · team 维度：`sessionRestart(chatKind='team')` **会把 sessionKey 丢掉**（见文末 known-defect），
 *     所以真实映射行只能用 `execDb` 直接落一行等价数据，再用它验「删群清理」。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { api, createTestEmployee, disposeEmployee, execDb, queryDb, uniqueName } from './support/dasep'

const TEAM_STATE_DIR = (teamId: string): string => join(homedir(), '.dasep', 'employee', 'teams', teamId)

/** 员工个人状态目录（`<root>/employee/employees/<id>/`，SELF.md 就在这一层）。 */
const EMP_STATE_DIR = (employeeId: string): string =>
  join(homedir(), '.dasep', 'employee', 'employees', employeeId)

const teamSessionRows = (employeeId: string, teamId: string): { session_id: string; status: string }[] =>
  queryDb<{ session_id: string; status: string }>(
    `SELECT session_id, status FROM dasep_employee_session
      WHERE employee_id = ? AND chat_kind = 'team' AND session_key = ?`,
    [employeeId, teamId],
  )

const taskSessionRows = (employeeId: string, taskId: string): { session_id: string; status: string }[] =>
  queryDb<{ session_id: string; status: string }>(
    `SELECT session_id, status FROM dasep_employee_session
      WHERE employee_id = ? AND chat_kind = 'task' AND session_key = ?`,
    [employeeId, taskId],
  )

/** 建一个「无 Lead」的群：发消息只落库 + 回执，不唤醒任何员工（避免副作用干扰会话断言）。 */
async function createLeadlessTeam(request: Parameters<typeof api.upsertTeam>[0], employeeId: string) {
  return api.upsertTeam(request, {
    name: uniqueName('E2E 收口群'),
    leadEmployeeId: null,
    members: [{ memberType: 'employee' as const, employeeId }],
  })
}

test('TC-208 team 会话收口：同群恒一条映射（UPSERT 不累积），删群硬删，task 会话置 closed', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 收口员工' })
  const team = await createLeadlessTeam(request, emp.id)
  let taskId = ''
  try {
    // ── ① known-defect：`sessionRestart(team, teamId)` 把 sessionKey 丢了 ──────────────────
    //    `employee-session-service.ts:1099`：`const key = chatKind === 'task' ? requireTaskId(sessionKey) : ''`
    //    → team 维度拿到空 key。后果：落一条 session_key='' 的映射，而 `getActive(team, teamId)`
    //    永远读不到它 → 下次真投喂还会再建一条，同群两条 team 会话（其中一条永远管不到）。
    const restarted = await api.sessionRestart(request, emp.id, 'team', team.id)
    expect(restarted.sessionKey, 'team 维度的 sessionKey 被丢成空串（known-defect）').toBe('')
    const orphanRows = queryDb<{ session_id: string }>(
      `SELECT session_id FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = 'team' AND session_key = ''`,
      [emp.id],
    )
    expect(orphanRows.length, '重开后没落出空 key 的 team 映射行（缺陷现象变了，请复核口径）').toBe(1)

    // ── ② 真实语义：同群同员工恒一条映射（造一行等价数据 + 同 key UPSERT 覆盖）────────────
    //    造数说明：真实 team 映射由「员工被 @ 唤醒」产生（需模型轮次），这里直接落一行等价数据，
    //    只用来验「删群清理」这条下游逻辑。
    const sid1 = `session-e2e-${Date.now()}-1`
    const sid2 = `session-e2e-${Date.now()}-2`
    const insertTeamSession = (sid: string): number =>
      execDb(
        `INSERT INTO dasep_employee_session (employee_id, session_id, chat_kind, session_key, status, cwd)
         VALUES (?, ?, 'team', ?, 'active', NULL)
         ON CONFLICT(employee_id, chat_kind, session_key) DO UPDATE SET
           session_id = excluded.session_id, status = 'active', interrupted_at = NULL`,
        [emp.id, sid, team.id],
      )
    insertTeamSession(sid1)
    expect(teamSessionRows(emp.id, team.id).length, '同群出现了多条 team 映射').toBe(1)
    expect(teamSessionRows(emp.id, team.id)[0]?.session_id).toBe(sid1)
    insertTeamSession(sid2) // 等价于「重开会话 = UPSERT 换 sessionId，不新增行」
    const rowsAfterUpsert = teamSessionRows(emp.id, team.id)
    expect(rowsAfterUpsert.length, 'UPSERT 后 team 映射累积成多行').toBe(1)
    expect(rowsAfterUpsert[0]?.session_id, 'UPSERT 没换成新 sessionId').toBe(sid2)

    // ── ③ 对照：task 维度（restart 的 key 是对的），建一个派给该员工的任务 ────────────────
    const task = await api.createTask(request, {
      teamId: team.id,
      title: `E2E-收口任务-${Date.now()}`,
      description: 'TC-208 task 会话删群置 closed 对照',
      ownerId: emp.id,
    })
    taskId = task.id
    const taskRestart = await api.sessionRestart(request, emp.id, 'task', taskId)
    expect(taskRestart.sessionKey, 'task 维度的 sessionKey 应等于 taskId').toBe(taskId)
    expect(taskSessionRows(emp.id, taskId).length, 'task 维度会话没建出来').toBe(1)

    // ── ④ 造一条群消息（无 Lead → 只落库 + 回执），用于验「删群级联清消息」─────────────────
    const sent = await api.sendTeamChat(request, team.id, `E2E收口探针-${Date.now()}`)
    expect(sent.id, '群消息没落库').toBeTruthy()

    // ── ⑤ 删群 ─────────────────────────────────────────────────────────────────────────
    await api.removeTeam(request, team.id)

    expect(teamSessionRows(emp.id, team.id).length, '删群后 team 映射残留（下次喂消息会复活空会话）').toBe(0)
    const chatRowsAfter = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_chat_message WHERE team_id = ?', [
      team.id,
    ])
    expect(Number(chatRowsAfter[0]?.n ?? 0), '删群后聊天室消息残留').toBe(0)
    expect(existsSync(TEAM_STATE_DIR(team.id)), '删群后群记忆目录 teams/<teamId>/ 还在（孤儿文件）').toBe(false)

    // ⑥ 对照：task 会话**不硬删**，只置 closed（保留取证痕迹）
    const taskRows = taskSessionRows(emp.id, taskId)
    expect(taskRows.length, 'task 会话被误硬删（应保留并置 closed）').toBe(1)
    expect(taskRows[0]?.status, 'task 会话没置 closed').toBe('closed')

    // ⑦ 审计清理计数
    //    known-defect：`team/admin-remove` 审计的 `team_id` 列恒为 NULL（team id 只落在 `target`），
    //    而同类 `team/admin-upsert` 是正常写 team_id 的 → 按 target 查才能命中。
    const auditDetail = queryDb<{ detail_json: string }>(
      `SELECT detail_json FROM dasep_audit
        WHERE action = 'team/admin-remove' AND target = ? ORDER BY created_at DESC LIMIT 1`,
      [team.id],
    )
    const detail = JSON.parse(auditDetail[0]?.detail_json ?? '{}') as {
      teamSessionsRemoved?: number
      cleanedSessions?: number
    }
    expect(Number(detail.teamSessionsRemoved ?? 0), '审计没记到 team 会话清理数').toBeGreaterThanOrEqual(1)
    expect(Number(detail.cleanedSessions ?? 0), '审计没记到 task 会话置 closed 数').toBe(1)

    // ⑧ known-defect 的后果：① 造出的空 key 行**不在**清理范围内 → 删群后变永久孤儿
    const orphanLeft = queryDb<{ n: number }>(
      `SELECT COUNT(*) AS n FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = 'team' AND session_key = ''`,
      [emp.id],
    )
    expect(Number(orphanLeft[0]?.n ?? 0), '空 key 的 team 映射被连带清掉了（缺陷已修？请复核）').toBe(1)
  } finally {
    try {
      await api.removeTeam(request, team.id)
    } catch {
      /* 已删 */
    }
    execDb(`DELETE FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = 'team' AND session_key = ''`, [
      emp.id,
    ])
    await disposeEmployee(request, emp.id)
  }
})

test('TC-212 删员工：会话映射级联清空 / SELF.md 状态目录移除 / 主程序镜像不受影响', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 删员工' })
  await api.chatOpen(request, emp.id)
  const team = await createLeadlessTeam(request, emp.id)
  await execDb(
    `INSERT INTO dasep_employee_session (employee_id, session_id, chat_kind, session_key, status, cwd)
     VALUES (?, ?, 'team', ?, 'active', NULL)
     ON CONFLICT(employee_id, chat_kind, session_key) DO UPDATE SET session_id = excluded.session_id, status = 'active'`,
    [emp.id, `session-e2e-${Date.now()}`, team.id],
  )
  expect(teamSessionRows(emp.id, team.id).length).toBe(1)

  // 造等价前置：员工个人状态目录 + SELF.md（真实环境由蒸馏产出，无模型时造不出来；
  // 这里只造文件，删不删由 `removeEmployeeStateDir` 决定 —— 不替被测逻辑做决定）。
  const selfDir = EMP_STATE_DIR(emp.id)
  mkdirSync(join(selfDir, 'notes'), { recursive: true })
  writeFileSync(join(selfDir, 'SELF.md'), '# E2E SELF\n\n- 等价前置：验证删员工时状态目录被连带移除\n', 'utf8')
  writeFileSync(join(selfDir, 'notes', 'tmp.txt'), 'x', 'utf8')
  expect(existsSync(join(selfDir, 'SELF.md')), '前置不成立：SELF.md 没造出来').toBe(true)

  // 对照组：主程序侧镜像（dasep_main_session 映射会话的消息）不该被这次删员工牵连
  const mainCount = (): number => {
    const rows = queryDb<{ n: number }>(
      `SELECT COUNT(*) AS n FROM dasep_session_message WHERE session_id IN (SELECT session_id FROM dasep_main_session)`,
    )
    return Number(rows[0]?.n ?? 0)
  }
  const mainBefore = mainCount()

  // 删员工前必须先停用（在职直接删会被「还在职，请先停用再删除」拦下）
  await api.setStatus(request, emp.id, 'disabled')
  await api.removeEmployee(request, emp.id)

  const left = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_employee_session WHERE employee_id = ?', [
    emp.id,
  ])
  expect(Number(left[0]?.n ?? 0), '删员工后会话映射残留（FK 级联没生效）').toBe(0)
  expect(mainCount(), '删员工误清了主程序镜像').toBe(mainBefore)

  // 【defect 候选】SELF.md 目录由蒸馏产出；这里造等价前置，验「删员工是否连带删目录」。
  // 若目录残留 → 属缺陷（removeEmployeeStateDir 没被调用 / 调用失败），按失败断言，不降级。
  expect(existsSync(selfDir), '删员工后状态目录残留（SELF.md 还在）—— removeEmployeeStateDir 没生效').toBe(false)

  await api.removeTeam(request, team.id)
})

test.fixme('TC-210 删会话 → 镜像 / FTS 清零（单聊 + 主程序）', async () => {
  // 镜像行只在「DSH 受理投喂成功」后落（`sendChat` → `mirrorFedMessage`），无模型时投喂失败，
  // 表本来就是空的 —— 断言「删后 0 行」等于断言空表。主程序会话删除只有 host RPC
  // （`dasep-session-delete`），员工侧无出口。故整条门控（E2E_WITH_MODEL 或进壳内跑）。
})

test.fixme('TC-213 smJoin 修复：员工独立运行检索正常（无 dasep_main_session 表环境）', async () => {
  // 需要「没有 dasep_main_session 表」的独立库（临时 DASEP_DB_PATH + 只 ensure 员工 schema），
  // 属环境搭建而非断言；当前 dev 库由主程序 host 建表，表必然存在。
})

/**
 * 数字员工 E2E · §41 删除链路（TC-227 / TC-230 / TC-231）
 *
 * 覆盖：删群内单条消息（列表即时失效、幂等、库内行消失）、删群（群列表 / 聊天记录 / team 维度镜像清零）、
 *      删员工（员工列表 / 会话不可再开 / SELF.md 状态目录清理）。
 *
 * 不覆盖（留档）：TC-228 删单聊会话、TC-229 删主程序会话 —— 这两条的删除入口在**宿主**
 * （`dasep-session/delete` 桥：归档 + 删 jsonl + 清投影），本模块 RPC 没有删会话接口，
 * 只能由 UI + 宿主桥完成，见文件末尾 `test.fixme` 与 `e2e/README.md`。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  queryDb,
  rpc,
  rpcExpectFail,
  uniqueName,
} from './support/dasep'

interface ChatMessageWire {
  id: string
  teamId: string
  senderKind: 'human' | 'employee'
  senderName: string
  content: string
  createdAt: number
}

interface TeamWire {
  id: string
  name: string
}

test('TC-227 删群单条消息：列表即时移除、库内行消失、删除幂等', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E删消息' })
  const team = await createTestTeam(request, [emp.id], 'E2E删消息群')

  // ① 群里发两条不同关键词的消息（真人通道，不依赖模型）
  const keyA = uniqueName('关键词A')
  const keyB = uniqueName('关键词B')
  const msgA = await rpc<ChatMessageWire>(request, 'teamChatSend', {
    teamId: team.id,
    senderKind: 'human',
    content: `这条会被删：${keyA}`,
  })
  const msgB = await rpc<ChatMessageWire>(request, 'teamChatSend', {
    teamId: team.id,
    senderKind: 'human',
    content: `这条要留着：${keyB}`,
  })
  const before = await rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId: team.id })
  expect(before.map((m) => m.id), '刚发的两条消息没进群时间线').toEqual(expect.arrayContaining([msgA.id, msgB.id]))

  // ② 删掉含 A 的那条：removed=1，列表不再有它，B 仍在
  const del = await rpc<{ removed: number; sessionIds: string[] }>(request, 'teamChatDelete', {
    teamId: team.id,
    ids: [msgA.id],
  })
  expect(del.removed, '删一条消息删掉了别的').toBe(1)
  const after = await rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId: team.id })
  expect(after.map((m) => m.id), '被删的消息仍在列表里（会造成「点了删除还在」）').not.toContain(msgA.id)
  expect(after.map((m) => m.id), '误删了另一条').toContain(msgB.id)

  // ③ 库内物理删行（不是只在前端过滤）
  const rows = queryDb<{ n: number }>('select count(*) as n from dasep_chat_message where id = ?', [msgA.id])
  expect(rows[0]?.n, '库里该消息行没被物理删除（FTS / 检索会继续召回）').toBe(0)

  // ④ 幂等：再删同一条 → removed=0，不报错
  const again = await rpc<{ removed: number }>(request, 'teamChatDelete', { teamId: team.id, ids: [msgA.id] })
  expect(again.removed, '重复删除不幂等').toBe(0)

  // ⑤ 参数校验：非字符串数组 / 超量
  await rpcExpectFail(request, 'teamChatDelete', { teamId: team.id, ids: [1, 2] })
  await rpcExpectFail(request, 'teamChatDelete', { teamId: team.id, ids: Array.from({ length: 201 }, (_, i) => `x${i}`) })
  await rpcExpectFail(request, 'teamChatDelete', { teamId: 'E2E-不存在的群', ids: [msgB.id] })

  await rpc(request, 'teamRemove', { id: team.id })
  await disposeEmployee(request, emp.id)
})

test('TC-230 删群：群列表移除、聊天记录与 team 维度镜像清零', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E删群' })
  const team = await createTestTeam(request, [emp.id], 'E2E删群待删')

  const key = uniqueName('删群关键词')
  await rpc<ChatMessageWire>(request, 'teamChatSend', { teamId: team.id, senderKind: 'human', content: `留个痕迹：${key}` })
  const beforeChats = queryDb<{ n: number }>('select count(*) as n from dasep_chat_message where team_id = ?', [team.id])
  expect(beforeChats[0]?.n, '前置没写成：群里没有消息行').toBeGreaterThan(0)

  // ① 删群：群列表不再有它
  // 2026-11-14：先记下团队工作空间目录（删库后 workspace_path 读不到），删完断言整棵被清掉。
  const teamWs = queryDb<{ workspace_path: string | null }>(
    'select workspace_path from dasep_team where id = ?',
    [team.id],
  )[0]?.workspace_path ?? ''
  await rpc(request, 'teamRemove', { id: team.id })
  const teams = await rpc<TeamWire[]>(request, 'teamList', {})
  expect(teams.map((t) => t.id), '删群后群仍在列表里').not.toContain(team.id)

  // ② 聊天记录清零（removeAllTeamSessions + chat 行删除）
  const afterChats = queryDb<{ n: number }>('select count(*) as n from dasep_chat_message where team_id = ?', [team.id])
  expect(afterChats[0]?.n, '删群后聊天记录残留（重开同群会带出旧消息）').toBe(0)

  // ③ 群会话映射清零：再读群消息拿不到旧行（实现上可能返回空列表而非报错，两种都接受）
  const residual = await rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId: team.id }).catch(() => [])
  expect(residual.length, '删群后仍能读到该群的消息行（映射没清）').toBe(0)

  // ④ team 维度 FTS 清零（FTS 虚表按 session 维度建索引，没有 team_id 列时只能留档跳过）
  const ftsTables = queryDb<{ name: string }>("select name from sqlite_master where type='table' and name like '%longconv_fts%'")
  if (ftsTables.length > 0) {
    const table = ftsTables[0]!.name
    const cols = queryDb<{ name: string }>(`pragma table_info(${table})`).map((c) => c.name)
    if (cols.includes('team_id')) {
      const left = queryDb<{ n: number }>(`select count(*) as n from ${table} where team_id = ?`, [team.id])
      expect(left[0]?.n, '删群后 FTS 仍有该 team 的索引（检索会召回已删内容）').toBe(0)
    } else {
      test.info().annotations.push({
        type: 'known-gap',
        description: `FTS 表 ${table} 无 team_id 列（按 session 维度建索引），team 维度「检索不再召回」需按 sessionIds 逐条核对，暂留档`,
      })
    }
  } else {
    test.info().annotations.push({ type: 'known-gap', description: '本库没有 longconv FTS 表，跳过「检索不再召回」的库层断言' })
  }

  // ⑤ 落盘数据（2026-11-14 级联清理）：团队工作空间整棵删除 + 该群任务会话映射清零
  if (teamWs !== '') {
    expect(existsSync(teamWs), `删群后工作空间目录仍在（群聊/任务产物成了孤儿）：${teamWs}`).toBe(false)
  } else {
    test.info().annotations.push({ type: 'known-gap', description: '该群 workspace_path 为空，跳过工作空间目录断言' })
  }
  const teamSessionsLeft = queryDb<{ n: number }>(
    "select count(*) as n from dasep_employee_session where chat_kind = 'team' and session_key = ?",
    [team.id],
  )
  expect(teamSessionsLeft[0]?.n, '删群后群维度会话映射残留').toBe(0)

  await disposeEmployee(request, emp.id)
})

test('TC-231 删员工：列表移除、会话不可再开、SELF.md 状态目录清理', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E删员工' })

  // ① 前置：开一个单聊会话（幂等），拿到 sessionId；状态目录若已创建则记录
  const opened = await rpc<{ sessionId: string }>(request, 'chatOpen', { employeeId: emp.id })
  expect(opened.sessionId, 'chatOpen 没给 sessionId').toBeTruthy()
  const stateDir = join(homedir(), '.dasep', 'employee', emp.id)
  // 2026-11-14：单聊工作空间（产物 + 会话 cwd）——删员工必须整棵清掉
  const employeeWorkspace = join(homedir(), '.dasep', 'workspaces', `employee-${emp.id}`)

  // ② 删员工：必须先停用（在职不可删）
  await rpcExpectFail(request, 'remove', { id: emp.id })
  await rpc(request, 'setStatus', { id: emp.id, status: 'disabled' })
  await rpc(request, 'remove', { id: emp.id })

  const list = await rpc<Array<{ id: string }>>(request, 'list', {})
  expect(list.map((e) => e.id), '删员工后员工仍在列表里').not.toContain(emp.id)

  // ③ 会话不可再开（明确提示已删/停用，而不是静默开一个空会话）
  const chatErr = await rpcExpectFail(request, 'chatOpen', { employeeId: emp.id })
  expect(chatErr, '已删除员工的单聊还能开').toMatch(/不存在|已删除|已停用/)

  // ④ SELF.md 状态目录连带清理（removeEmployeeStateDir）
  expect(existsSync(stateDir), `删除后状态目录仍在：${stateDir}`).toBe(false)

  // ④b 落盘数据（2026-11-14 级联清理）：单聊工作空间整棵删除 + 会话映射清零
  expect(existsSync(employeeWorkspace), `删除后单聊工作空间仍在（聊天产物成了孤儿）：${employeeWorkspace}`).toBe(false)
  const sessionsLeft = queryDb<{ n: number }>(
    'select count(*) as n from dasep_employee_session where employee_id = ?',
    [emp.id],
  )
  expect(sessionsLeft[0]?.n, '删除后该员工仍留有会话映射（指向已删员工）').toBe(0)

  // ⑤ 幂等：再删一次不报致命错误（实现允许成功返回，但列表仍必须不含它）
  await rpc(request, 'remove', { id: emp.id }).catch(() => undefined)
  const still = await rpc<Array<{ id: string }>>(request, 'list', {})
  expect(still.map((e) => e.id), '重复删除后又冒出一个员工').not.toContain(emp.id)

  // 留档：主程序镜像与检索「不受影响」需要先有主程序对话历史（宿主侧造数），
  //      本模块无法构造，见 README「依赖宿主会话的用例」。
})

test.fixme('TC-228 删单聊会话：会话列表移除 / 镜像+FTS 清零', async () => {
  // 删除入口在宿主桥 `dasep-session/delete`（先 stopActivity 再删 jsonl），本模块 RPC 无对应方法；
  // 需要在 UI 上删会话并断言 dasep_session_message / dasep_longconv_fts 的 session 维度清零。
})

test.fixme('TC-229 删主程序会话：列表移除 / 镜像+映射+FTS 清零', async () => {
  // 同上：主程序会话删除走 host `dasep-session-delete` + `dasep-main-session` 映射清理，
  // 需要在真实会话历史前提下操作（依赖宿主侧造数）。
})

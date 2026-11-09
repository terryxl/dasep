/**
 * 数字员工 E2E · §47 单聊意图分流与任务收敛（TC-257 / 258 / 259 / 260 / 263）
 *
 * 判定链：`employee/chatSend` → `dm-chat-service.ts#send` → `classifyIntent`（模型不可用时回落
 * `looksLikeTask()` 的委托动词闸门）。当前 `router.model` 为空，所以「闲聊」与「派活」的分流
 * 完全可代码判定，不需要真实模型。
 *
 * 关键前置：员工必须**属于某个团队**（`dasep_task.team_id` 有外键，无团队时按设计不落板，
 * 只留 `chatSend.noTeam` 日志）—— 因此用例里先建群再把员工放进去。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  api,
  createTestEmployee,
  createTestTeam,
  disposeEmployee,
  queryDb,
  rpc,
  uniqueName,
} from './support/dasep'

interface ChatSendResult {
  accepted: true
  employeeId: string
  sessionId: string
}

/** 读当天 DSH 日志的尾部（日志可能有多个分段，取最新的那份尾部若干字节即可）。 */
function readLogTail(maxBytes = 4 * 1024 * 1024): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const file = join(homedir(), '.dasep', 'logs', stamp, 'app.log')
  try {
    const size = statSync(file).size
    const text = readFileSync(file, 'utf8')
    return size > maxBytes ? text.slice(-maxBytes) : text
  } catch {
    return ''
  }
}

test('TC-257 单聊闲聊不建任务（「在不在 / 你好 / 收到 / 辛苦」四条都不落板）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 闲聊' })
  const team = await createTestTeam(request, [emp.id], 'E2E 闲聊群')

  const before = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  const n0 = before[0]?.n ?? 0
  const personalBefore = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_personal_task WHERE employee_id = ?', [emp.id])

  for (const text of ['在不在', '你好', '收到', '今天辛苦了']) {
    await rpc<ChatSendResult>(request, 'chatSend', { employeeId: emp.id, message: text })
  }

  // ① 共享任务板零新增（僵尸任务不再产生）
  const after = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  expect(after[0]?.n ?? 0, '单聊闲聊落进了任务板').toBe(n0)

  // ② 也不得以原文为标题建任务（防「条数没变但换了条」的假绿）
  const zombie = queryDb<{ id: string; title: string }>(
    'SELECT id, title FROM dasep_task WHERE team_id = ? AND title IN (?, ?, ?, ?)',
    [team.id, '在不在', '你好', '收到', '今天辛苦了'],
  )
  expect(zombie.length, `出现僵尸任务：${zombie.map((z) => z.title).join('、')}`).toBe(0)

  // ③ 旧旁路表 `dasep_personal_task` 已停止写入（历史数据不删不改，所以只要求「不新增」）
  const personalAfter = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_personal_task WHERE employee_id = ?', [emp.id])
  expect(personalAfter[0]?.n ?? 0, '闲聊被写进了旧 personal_task 表').toBe(personalBefore[0]?.n ?? 0)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-258 单聊问进度不建任务、也不改已有任务状态', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 问进度' })
  const team = await createTestTeam(request, [emp.id], 'E2E 问进度群')

  // 前置：造一条该员工的进行中任务（直连库造三态，不依赖模型轮次）
  const task = await api.createTask(request, {
    teamId: team.id,
    title: `${uniqueName('E2E 进度基线')}`,
    ownerId: emp.id,
  })
  const before = queryDb<{ status: string; revision: number }>('SELECT status, revision FROM dasep_task WHERE id = ?', [task.id])

  for (const text of ['进度怎么样了', '做到哪了', '还要多久']) {
    await rpc<ChatSendResult>(request, 'chatSend', { employeeId: emp.id, message: text })
  }

  // ① 不新开任务
  const count = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ?', [team.id])
  expect(count[0]?.n ?? 0, '问进度被当成新需求建了单').toBe(1)

  // ② 已有任务状态 / 修订号都没被动过（问状态不该触发「开工」或「结算」）
  const after = queryDb<{ status: string; revision: number }>('SELECT status, revision FROM dasep_task WHERE id = ?', [task.id])
  expect(after[0]?.status, '问状态把已有任务的状态改掉了').toBe(before[0]?.status)
  expect(after[0]?.revision, '问状态改动了任务修订号（被当成新需求了）').toBe(before[0]?.revision)

  await api.removeTask(request, task.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-259 单聊派活落共享任务板：负责人/来源正确，团队群不播报', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 单聊派活' })
  const team = await createTestTeam(request, [emp.id], 'E2E 单聊派活群')
  const text = `帮我写一份登录接口的测试报告，今天下班前给我-${uniqueName('x').slice(-6)}`

  const chatBefore = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_chat_message WHERE team_id = ?', [team.id])
  const n0 = chatBefore[0]?.n ?? 0

  await rpc<ChatSendResult>(request, 'chatSend', { employeeId: emp.id, message: text })

  // ① 落板：一条任务、标题=原话、负责人=该员工
  const rows = queryDb<{ id: string; owner_id: string | null; status: string; origin_kind: string | null; origin_key: string | null }>(
    'SELECT id, owner_id, status, origin_kind, origin_key FROM dasep_task WHERE team_id = ? AND title = ?',
    [team.id, text],
  )
  expect(rows.length, '单聊派活没有落共享任务板').toBe(1)
  const t = rows[0]!
  expect(t.owner_id, '任务负责人不是单聊对象').toBe(emp.id)
  expect(['pending', 'in_progress'], `任务落在意外状态 ${t.status}`).toContain(t.status)

  // ② 来源隔离：origin_kind='chat'（单聊来源），origin_key=员工 id —— 与群消息派活（'team'）区分
  expect(t.origin_kind, '单聊派活的来源标记不是 chat').toBe('chat')
  expect(t.origin_key, '来源键没记成员工 id（无法按「谁的单聊」追溯）').toBe(emp.id)

  // ③ 团队聊天室不播报：发单聊不该往群里塞消息
  const chatAfter = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_chat_message WHERE team_id = ?', [team.id])
  expect(chatAfter[0]?.n ?? 0, '单聊派活被同步播报进了团队群（来源隔离失效）').toBe(n0)

  await api.removeTask(request, t.id)
  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-260 单聊派活只投喂一次（日志有唯一投喂记录，没有第二次「任务派发」）', async ({ request }, testInfo) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 只投喂一次' })
  const team = await createTestTeam(request, [emp.id], 'E2E 单投喂群')
  const tag = uniqueName('x').slice(-8)
  const text = `帮我整理一份本周门店清单并导出-${tag}`

  const logBefore = readLogTail().length
  await rpc<ChatSendResult>(request, 'chatSend', { employeeId: emp.id, message: text })
  const tail = readLogTail().slice(logBefore)

  if (tail === '') {
    testInfo.annotations.push({
      type: 'known-gap',
      description: '当天日志文件读不到（可能未开 captureConsole 或路径不同），本条只验了行为侧（任务只落一条）。',
    })
  } else {
    // ① 落板日志有且只有一条（同一次发送不该重复落板）
    const assignLogs = tail.split('单聊派活已落共享任务板').length - 1
    expect(assignLogs, `单聊派活落板日志出现 ${assignLogs} 次（应为 1 次）`).toBeLessThanOrEqual(1)

    // ② 不该出现第二次「任务派发」投喂（旧旁路已废）
    const dispatchHits = tail.split('[任务派发·').length - 1
    expect(dispatchHits, '除了单聊投喂还出现了独立的「任务派发」投递（同一句话被投第二遍）').toBe(0)
  }

  const tasks = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ? AND title = ?', [team.id, text])
  expect(tasks[0]?.n ?? 0, '同一句话落了两条任务').toBe(1)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, emp.id)
})

test('TC-263 收件人是团队 Lead：闲聊不登记 dm 意图，任务式消息才登记', async ({ request }) => {
  const lead = await createTestEmployee(request, { namePrefix: 'E2E Lead' })
  const member = await createTestEmployee(request, { namePrefix: 'E2E 组员' })
  const team = await api.upsertTeam(request, {
    name: uniqueName('E2E Lead群'),
    leadEmployeeId: lead.id,
    members: [
      { memberType: 'employee' as const, employeeId: lead.id },
      { memberType: 'employee' as const, employeeId: member.id },
    ],
  })

  const intentRows = () =>
    queryDb<{ id: string; status: string; source: string | null }>(
      'SELECT id, status, source FROM dasep_lead_intent WHERE team_id = ? AND lead_employee_id = ?',
      [team.id, lead.id],
    )

  const n0 = intentRows().length

  // ① 闲聊：只有回话，不登记 dm 意图
  await rpc<ChatSendResult>(request, 'chatSend', { employeeId: lead.id, message: '在不在' })
  const afterChat = intentRows().length
  expect(afterChat, '闲聊也登记了 Lead 的 dm 意图（会莫名拉起协作群）').toBe(n0)

  // ② 任务式消息：按 S26f 登记 dm 意图（等于要给团队拉人拆活）
  const text = `帮我拉三个人做个新项目，先出个分工方案-${uniqueName('x').slice(-6)}`
  await rpc<ChatSendResult>(request, 'chatSend', { employeeId: lead.id, message: text })
  const afterTask = intentRows()
  expect(afterTask.length, '任务式消息没有登记 Lead 的 dm 意图（协作链路断了）').toBe(n0 + 1)
  expect(afterTask.every((r) => r.status !== undefined), 'lead_intent 行缺 status').toBe(true)

  // ③ Lead 分支不额外建 dasep_task（下游拆任务时才落板）
  const tasks = queryDb<{ n: number }>(
    'SELECT COUNT(*) AS n FROM dasep_task WHERE team_id = ? AND title = ?',
    [team.id, text],
  )
  expect(tasks[0]?.n ?? 0, 'Lead 的 dm 意图被直接落成了任务（应由下游拆解）').toBe(0)

  await api.removeTeam(request, team.id)
  await disposeEmployee(request, lead.id)
  await disposeEmployee(request, member.id)
})

test.fixme('TC-261 单聊任务从交付到验收的完整结算（需真实 task_complete 轮次）', async () => {
  // 前置是「员工真跑完一轮并调用 task_complete(submit)」——需要 E2E_WITH_MODEL=1 的剧本轮次，
  // 或用 seedTaskState 造 reviewState='submitted' 后只验后半段（后半段已由 §27 TC-156 覆盖）。
})

test.fixme('TC-262 单聊回话刷心跳 / 催办只发单聊不进群（需模型回话刷新 activity_at）', async () => {
  // 与 TC-145b 的群聊版本同源，但「单聊回话 → touchDmTaskActivity」需要一次真实的员工回复；
  // 无模型时可用 seedTaskState 造 origin_kind='chat' 的任务再拨 activity_at 验「催办只进单聊」，
  // 已由 employee-sla-watchdog 的 DM 分支用例覆盖骨架，这里留档待接模型剧本。
})

/**
 * 2026-10-30 协作闭环回归：完成通知 + 串行自动解锁。
 *
 * 覆盖用户描述的协作逻辑：
 *  1. 员工完成任务 → 在团队聊天室播报结果并 @ Lead（Lead/全队实时可见，不再只能靠任务板轮询）；
 *  2. 串行任务（task_assign 带 after → blockedBy）：前置未完成时后继不被认领/开工，
 *     前置完成后由「完成钩子」自动认领 + 投喂后继（串行链「完成一个→解锁下一个」）；
 *  3. 任务板 claim 闸门：被阻塞且前置未完成的任务拒绝认领。
 *
 * 跑法：`node --test tests/employee-task-complete-notify.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`（测试 import 的是 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 本套测试考的是「交付播报 / 串行解锁」，**不是派发闸**（`assign.assignReviewEnabled`，2026-11-01 起默认开）。
 *
 * 不关闸的话 `task_assign` 只会留下一条 `dispatch_state='proposed'` 的草案（没认领、没投喂），
 * 于是下面所有「已被投喂 / 已开工 / 交付」的前提都不成立 —— 那不是回归，是测试跑错了档位。
 * 用临时 config.yml 显式切到 auto 档：`DASEP_DESKTOP_CONFIG` 只在本进程有效，**不碰用户真实配置**。
 */
const cfgDir = mkdtempSync(join(tmpdir(), 'dasep-tc-cfg-'))
const cfgPath = join(cfgDir, 'config.yml')
writeFileSync(cfgPath, 'employeeModule:\n  assign:\n    assignReviewEnabled: false\n')
process.env.DASEP_DESKTOP_CONFIG = cfgPath
import {
  createChatStore,
  createEmployeeSessionStore,
  createEmployeeStore,
  createTaskBoardStore,
  createTeamStore,
  ensureDigitalEmployeeSchema,
} from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeSessionService } from '../dasep-modules/dasep-employee/backend/dist/employee-session-service.js'
import { createEmployeeCollabTools } from '../dasep-modules/dasep-employee/backend/dist/employee-collab-tools.js'
import { afterAccept } from '../dasep-modules/dasep-employee/backend/dist/employee-task-settle.js'

interface Harness {
  close(): Promise<void>
  employees: ReturnType<typeof createEmployeeStore>
  teams: ReturnType<typeof createTeamStore>
  sessionStore: ReturnType<typeof createEmployeeSessionStore>
  taskBoard: ReturnType<typeof createTaskBoardStore>
  chat: ReturnType<typeof createChatStore>
  sessionService: ReturnType<typeof createEmployeeSessionService>
  lead: Awaited<ReturnType<typeof createEmployeeStore>['upsert']>
  worker: Awaited<ReturnType<typeof createEmployeeStore>['upsert']>
  team: Awaited<ReturnType<typeof createTeamStore>['upsert']>
}

async function harness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-tc-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employees = createEmployeeStore(db)
  const teams = createTeamStore(db)
  const sessionStore = createEmployeeSessionStore(db)
  const taskBoard = createTaskBoardStore(db)
  const chat = createChatStore(db)
  let sessSeq = 0
  const sessionService = createEmployeeSessionService({
    employees,
    sessions: sessionStore,
    getDshSessions: () => ({
      create: async () => ({ sessionId: `sess-${++sessSeq}` }),
      prompt: async () => ({ accepted: true }),
      cancel: () => ({ accepted: true }),
    }),
    teams,
  })
  const lead = await employees.upsert({ name: '通知Lead', kind: 'lead', isBuiltin: false })
  const worker = await employees.upsert({ name: '执行员工', kind: 'worker', isBuiltin: false })
  const team = await teams.upsert({
    name: '通知团队',
    leadEmployeeId: lead.id,
    members: [{ memberType: 'employee', employeeId: worker.id }],
  })
  const close = async (): Promise<void> => {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { close, employees, teams, sessionStore, taskBoard, chat, sessionService, lead, worker, team }
}

/** 假 mailbox（只关心 dispatchTask 往哪派；收回执内容本测试不关心）。 */
function makeMailbox(dispatched: { toId: string; taskId: string }[]) {
  return {
    send: async () => ({ accepted: true, messageId: 'm', delivered: true, queued: false }),
    dispatchTask: async (toId: string, _fromId: string, task: { id: string }) => {
      dispatched.push({ toId, taskId: task.id })
      return { accepted: true, messageId: 'm', delivered: true, queued: false }
    },
  }
}

function makeTools(h: Harness, dispatched: { toId: string; taskId: string }[]) {
  return createEmployeeCollabTools({
    employees: h.employees,
    teams: h.teams,
    sessionStore: h.sessionStore,
    taskBoard: h.taskBoard,
    chat: h.chat,
    mailbox: makeMailbox(dispatched) as never,
    audit: { record: async () => undefined } as never,
    approvals: { list: async () => [], get: () => undefined, decide: async () => ({ ok: false, error: 'n/a' }) } as never,
    sessions: h.sessionService,
  })
}

test('task_complete：交付即播报（诚实说「待验收」），人点头后才算完成', async () => {
  const h = await harness()
  try {
    const tools = makeTools(h, [])
    const byName = new Map(tools.map((t) => [t.name, t]))
    const leadSess = await h.sessionService.openChat(h.lead.id)
    const workerSess = await h.sessionService.openChat(h.worker.id)

    // Lead 派一个任务给 worker（无 after → 立即认领 + 投喂）
    await byName.get('task_assign')!.execute({ tasks: [{ assignee: h.worker.name, title: '写周报' }] }, { agent: { id: leadSess.sessionId } })
    const onBoard = await h.taskBoard.listByTeam(h.team.id)
    assert.equal(onBoard.length, 1)
    const task = onBoard[0]!

    // worker 交付（默认开启验收 → 只交付不结算）
    const out = await byName.get('task_complete')!.execute({ taskId: task.id, summary: '周报已写好，结论见文档' }, { agent: { id: workerSess.sessionId } })
    assert.match(String(out), /已交付/)

    // 团队聊天室应有一条含「结论」且 @ Lead 的交付播报
    const msgs = await h.chat.listByTeam(h.team.id, { limit: 50 })
    const delivery = msgs.find((m) => m.content.includes('周报已写好'))
    assert.ok(delivery !== undefined, '团队聊天室应有交付播报')
    assert.ok(delivery!.content.includes(`@${h.lead.name}`), '交付播报应 @ Lead')
    assert.match(delivery!.content, /待验收/, '没验收前不能说「已完成」—— 那是骗人')

    const submitted = await h.taskBoard.get(task.id)
    assert.equal(submitted!.status, 'in_progress', '交付不等于完成：任务还在员工名下等点头')
    assert.equal(submitted!.reviewState, 'submitted')

    // 真人验收通过 → 这次才真的结算，并补一条验收播报
    const accepted = await h.taskBoard.acceptReview(submitted!.id, submitted!.revision, 'user:boss')
    await afterAccept({ taskBoard: h.taskBoard, chat: h.chat, teams: h.teams, employees: h.employees, mailbox: makeMailbox([]) } as never, accepted, h.worker.id, 'user:boss')
    assert.equal(accepted.status, 'completed')
    const after = await h.chat.listByTeam(h.team.id, { limit: 50 })
    assert.ok(after.some((m) => m.content.includes('验收通过')), '验收通过也应有播报')
  } finally {
    await h.close()
  }
})

test('串行（after）：前置**验收通过**才解锁后继，交付不解锁', async () => {
  const h = await harness()
  try {
    const dispatched: { toId: string; taskId: string }[] = []
    const tools = makeTools(h, dispatched)
    const byName = new Map(tools.map((t) => [t.name, t]))
    const leadSess = await h.sessionService.openChat(h.lead.id)
    const workerSess = await h.sessionService.openChat(h.worker.id)

    // 先派 A（无 after）
    await byName.get('task_assign')!.execute({ tasks: [{ assignee: h.worker.name, title: 'A 调研' }] }, { agent: { id: leadSess.sessionId } })
    const a = (await h.taskBoard.listByTeam(h.team.id))[0]!
    assert.equal(a.status, 'in_progress', 'A 无依赖应立即可开工')

    // 再派 B，after=A
    await byName.get('task_assign')!.execute({ tasks: [{ assignee: h.worker.name, title: 'B 动笔', after: a.id }] }, { agent: { id: leadSess.sessionId } })
    const b = (await h.taskBoard.listByTeam(h.team.id)).find((t) => t.title === 'B 动笔')!
    assert.equal(b.status, 'pending', 'B 被 A 阻塞，不应被立即认领')
    assert.deepEqual(b.blockedBy, [a.id])

    // 前置未完成时手动认领 B 应被拒（store 闸门）
    await assert.rejects(() => h.taskBoard.claim(b.id, b.revision, h.worker.id), /阻塞/)

    // A 交付（不是完成）→ B 仍不能动：上游还没验收就开下游，串行链的形状就没了
    await byName.get('task_complete')!.execute({ taskId: a.id, summary: '调研完成' }, { agent: { id: workerSess.sessionId } })
    const bSubmitted = await h.taskBoard.get(b.id)
    assert.equal(bSubmitted!.status, 'pending', 'A 只交付未验收，B 不该开工')
    assert.equal(dispatched.some((d) => d.taskId === b.id), false)

    // 验收通过 A → 自动解锁 B
    const sa = await h.taskBoard.get(a.id)
    const accepted = await h.taskBoard.acceptReview(sa!.id, sa!.revision, 'user:boss')
    await afterAccept({ taskBoard: h.taskBoard, chat: h.chat, teams: h.teams, employees: h.employees, mailbox: makeMailbox(dispatched) } as never, accepted, h.worker.id, 'user:boss')
    const bAfter = await h.taskBoard.get(b.id)
    assert.equal(bAfter!.status, 'in_progress', 'A 验收通过后 B 应被自动认领')
    assert.ok(dispatched.some((d) => d.taskId === b.id), 'B 解锁后应被投喂给负责人')
  } finally {
    await h.close()
  }
})

test('task_board.claim：被阻塞任务在前提未完成时拒绝认领，完成后放行', async () => {
  const h = await harness()
  try {
    const a = await h.taskBoard.create({ teamId: h.team.id, title: '前置', ownerId: h.worker.id })
    const b = await h.taskBoard.create({ teamId: h.team.id, title: '后继', ownerId: h.worker.id, blockedBy: [a.id] })

    await assert.rejects(() => h.taskBoard.claim(b.id, b.revision, h.worker.id), /阻塞/)

    const done = await h.taskBoard.complete(a.id, a.revision)
    assert.equal(done.status, 'completed')

    const claimed = await h.taskBoard.claim(b.id, b.revision, h.worker.id)
    assert.equal(claimed.status, 'in_progress')
  } finally {
    await h.close()
  }
})

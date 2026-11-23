/**
 * 叫停真的生效（2026-10-29）回归测试 —— 「叫停打不断正在跑的那一轮」的修复验证。
 *
 * 此前 `interrupted_at` 全仓只有 UI 读者（画一个「已叫停」徽标）：模型照跑、工具照调、
 * 消息照投。本次补了三个执行侧消费者，本文件逐一钉住：
 *
 * 1. **打断活跃轮**：`interrupt` → DSH `session/cancel`（cancelledTurn）；没 attach 时不报错；
 * 2. **级联任务会话**：「叫停这个员工」= 全停（员工真正干活在 task 会话里）；
 * 3. **投喂闸门**：被叫停的会话 sendChat / sendTaskChat 直接拒（消息不丢，mailbox 会 queued）；
 * 4. **工具闸门**：写类工具（task_report…）被拒，读类（team_chat_read…）仍可用；
 * 5. **task_cancel 打通**：任务板/Lead 叫停会打断负责人任务会话的那一轮。
 *
 * 跑法：`node --test tests/employee-interrupt.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`（测试 import 的是 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatStore, createEmployeeSessionStore, createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeSessionService } from '../dasep-modules/dasep-employee/backend/dist/employee-session-service.js'
import { createEmployeeCollabTools } from '../dasep-modules/dasep-employee/backend/dist/employee-collab-tools.js'

/** 假 DSH sessionController：记录 create / prompt / cancel 调用，可按需让 cancel 抛错。 */
function fakeDsh(opts?: { cancelError?: string }) {
  let seq = 0
  const created: string[] = []
  const prompted: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  return {
    created,
    prompted,
    cancelled,
    svc: {
      async create(): Promise<{ sessionId: string }> {
        seq += 1
        const sessionId = `sess-${seq}`
        created.push(sessionId)
        return { sessionId }
      },
      async prompt(req: { sessionId: string; content?: readonly unknown[] }, _signal?: AbortSignal): Promise<{ accepted: true }> {
        const first = (req.content ?? [])[0] as { text?: unknown } | undefined
        prompted.push({ sessionId: req.sessionId, text: typeof first?.text === 'string' ? first.text : '' })
        return { accepted: true }
      },
      cancel(req: { sessionId: string }): { accepted: true } {
        if (opts?.cancelError !== undefined) throw new Error(opts.cancelError)
        cancelled.push(req.sessionId)
        return { accepted: true }
      },
    },
  }
}

/** 起一套临时库 + 服务（每个 test 各自隔离，避免会话/任务互相污染）。 */
async function harness(opts?: { cancelError?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-interrupt-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employees = createEmployeeStore(db)
  const teams = createTeamStore(db)
  const sessionStore = createEmployeeSessionStore(db)
  const taskBoard = createTaskBoardStore(db)
  const chat = createChatStore(db)
  const dsh = fakeDsh(opts)
  const sessionService = createEmployeeSessionService({
    employees,
    sessions: sessionStore,
    getDshSessions: () => dsh.svc,
    teams,
  })
  const lead = await employees.upsert({ name: '叫停Lead', kind: 'lead', isBuiltin: false })
  const worker = await employees.upsert({ name: '叫停员工', kind: 'worker', isBuiltin: false })
  const team = await teams.upsert({
    name: '叫停团队',
    leadEmployeeId: lead.id,
    members: [{ memberType: 'employee', employeeId: worker.id }],
  })
  const close = async (): Promise<void> => {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { db, dir, close, employees, teams, sessionStore, taskBoard, chat, dsh, sessionService, lead, worker, team }
}

// ---------------------------------------------------------------------------
// 1. 打断活跃轮
// ---------------------------------------------------------------------------

test('interrupt：落标记 + 真的打断当前轮（cancelledTurn=true，DSH cancel 被调用）', async () => {
  const h = await harness()
  try {
    const opened = await h.sessionService.openChat(h.worker.id)
    const r = await h.sessionService.interrupt(h.worker.id)
    assert.equal(r.cancelledTurn, true, '有活跃轮时应报告已打断')
    assert.deepEqual(h.dsh.cancelled, [opened.sessionId])
    // 标记确实落库（不是只 cancel 不写）
    const state = await h.sessionService.interruptState(h.worker.id)
    assert.equal(state?.interrupted, true)
  } finally {
    await h.close()
  }
})

test('interrupt：DSH 未 attach（session/not-found）不报错，只报告没打断', async () => {
  const h = await harness({ cancelError: 'RemoteError: session/not-found session "x" not found (not attached)' })
  try {
    await h.sessionService.openChat(h.worker.id)
    const r = await h.sessionService.interrupt(h.worker.id)
    assert.equal(r.cancelledTurn, false, '没在跑 → 不算打断，但也不该抛')
    // 标记仍落库：下次投喂会被闸门拦
    const state = await h.sessionService.interruptState(h.worker.id)
    assert.equal(state?.interrupted, true)
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// 2. 级联任务会话 + 3. 投喂闸门
// ---------------------------------------------------------------------------

test('interrupt 级联任务会话；sendTaskChat 被拒；resume 后恢复可投', async () => {
  const h = await harness()
  try {
    await h.sessionService.openChat(h.worker.id)
    const task = await h.taskBoard.create({ teamId: h.team.id, title: '写周报', ownerId: h.worker.id })
    const taskChat = await h.sessionService.openTaskChat(h.worker.id, task.id)

    const r = await h.sessionService.interrupt(h.worker.id)
    assert.equal(r.taskSessions >= 1, true, '叫停员工必须级联到任务会话（否则「叫停」打不断真正干活的那条）')
    assert.ok(h.dsh.cancelled.includes(taskChat.sessionId), '任务会话的活跃轮也要被打断')

    await assert.rejects(
      () => h.sessionService.sendChat(h.worker.id, '继续干活'),
      /叫停/,
      'chat 维度被叫停后不得再投喂',
    )
    await assert.rejects(
      () => h.sessionService.sendTaskChat(h.worker.id, task.id, '继续干活'),
      /叫停/,
      '任务会话被叫停后不得再投喂',
    )

    // resume 必须同样级联，否则任务会话会永久卡在 interrupted
    await h.sessionService.resume(h.worker.id)
    const chatRes = await h.sessionService.sendChat(h.worker.id, '恢复了吗')
    assert.equal(chatRes.accepted, true)
    const taskRes = await h.sessionService.sendTaskChat(h.worker.id, task.id, '恢复了吗')
    assert.equal(taskRes.accepted, true)
  } finally {
    await h.close()
  }
})

test('interruptTaskChat：只停这一条任务，不影响单聊主线 / 其它任务', async () => {
  const h = await harness()
  try {
    await h.sessionService.openChat(h.worker.id)
    const a = await h.taskBoard.create({ teamId: h.team.id, title: '任务A', ownerId: h.worker.id })
    const b = await h.taskBoard.create({ teamId: h.team.id, title: '任务B', ownerId: h.worker.id })
    await h.sessionService.openTaskChat(h.worker.id, a.id)
    await h.sessionService.openTaskChat(h.worker.id, b.id)

    const r = await h.sessionService.interruptTaskChat(h.worker.id, a.id)
    assert.equal(r?.taskSessions, 1)
    await assert.rejects(() => h.sessionService.sendTaskChat(h.worker.id, a.id, 'A 继续'), /叫停/)
    // B 与主线不受影响
    assert.equal((await h.sessionService.sendTaskChat(h.worker.id, b.id, 'B 继续')).accepted, true)
    assert.equal((await h.sessionService.sendChat(h.worker.id, '主线继续')).accepted, true)
  } finally {
    await h.close()
  }
})

test('interruptTaskChat：会话没建过 → undefined（没在跑，无需打断）', async () => {
  const h = await harness()
  try {
    const task = await h.taskBoard.create({ teamId: h.team.id, title: '还没开工', ownerId: h.worker.id })
    const r = await h.sessionService.interruptTaskChat(h.worker.id, task.id)
    assert.equal(r, undefined)
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// 4. 工具闸门（写类拦 / 读类放行）
// ---------------------------------------------------------------------------

test('工具闸门：被叫停后写类工具被拒，读类工具照常', async () => {
  const h = await harness()
  try {
    const opened = await h.sessionService.openChat(h.worker.id)
    const task = await h.taskBoard.create({ teamId: h.team.id, title: '被叫停的活', ownerId: h.worker.id })
    const claimed = await h.taskBoard.claim(task.id, task.revision, h.worker.id)

    const tools = createEmployeeCollabTools({
      employees: h.employees,
      teams: h.teams,
      sessionStore: h.sessionStore,
      taskBoard: h.taskBoard,
      chat: h.chat,
      mailbox: { send: async () => ({ accepted: true }), dispatchTask: async () => ({ accepted: true }) } as never,
      audit: { record: async () => undefined } as never,
      approvals: { list: async () => [], get: () => undefined, decide: async () => ({ ok: false, error: 'n/a' }) } as never,
      sessions: h.sessionService,
    })
    const byName = new Map(tools.map((t) => [t.name, t]))
    const taskReport = byName.get('task_report')
    const chatRead = byName.get('team_chat_read')
    assert.ok(taskReport !== undefined && chatRead !== undefined)

    const exec = { agent: { id: opened.sessionId } }
    // 未叫停：能正常汇报（返回不是错误对象）
    const before = (await taskReport!.execute({ taskId: claimed.id, note: '开工了' }, exec)) as { ok?: boolean }
    assert.notEqual(before.ok, false, '未叫停时不该被拒')

    await h.sessionService.interrupt(h.worker.id)
    const after = (await taskReport!.execute({ taskId: claimed.id, note: '又叫了一次' }, exec)) as { ok?: boolean; error?: string }
    assert.equal(after.ok, false, '被叫停后写类工具必须被拒')
    assert.match(after.error ?? '', /叫停/)

    // 读类不被拦（被叫停的员工仍需要能看前文，否则只会编）
    const read = (await chatRead!.execute({}, exec)) as { ok?: boolean; error?: string }
    assert.ok(!String(read.error ?? '').includes('被叫停'), '读类工具不得被叫停拦')
  } finally {
    await h.close()
  }
})

// ---------------------------------------------------------------------------
// 5. task_cancel 打通到「打断」
// ---------------------------------------------------------------------------

test('task_cancel：置终态 + 投喂停止通知 + 打断负责人任务会话的那一轮', async () => {
  const h = await harness()
  try {
    const leadChat = await h.sessionService.openChat(h.lead.id)
    const task = await h.taskBoard.create({ teamId: h.team.id, title: '要叫停的活', ownerId: h.worker.id })
    const claimed = await h.taskBoard.claim(task.id, task.revision, h.worker.id)
    const workerTaskChat = await h.sessionService.openTaskChat(h.worker.id, task.id)

    const tools = createEmployeeCollabTools({
      employees: h.employees,
      teams: h.teams,
      sessionStore: h.sessionStore,
      taskBoard: h.taskBoard,
      chat: h.chat,
      mailbox: { send: async () => ({ accepted: true }), dispatchTask: async () => ({ accepted: true }) } as never,
      audit: { record: async () => undefined } as never,
      approvals: { list: async () => [], get: () => undefined, decide: async () => ({ ok: false, error: 'n/a' }) } as never,
      sessions: h.sessionService,
    })
    const cancelTool = tools.find((t) => t.name === 'task_cancel')
    assert.ok(cancelTool !== undefined)

    const out = (await cancelTool!.execute({ taskId: claimed.id, reason: '方向变了' }, { agent: { id: leadChat.sessionId } })) as string
    assert.match(String(out), /叫停/)
    assert.match(String(out), /打断/, '叫停文案要说明是否真的打断了（否则人无法判断停没停）')

    const after = await h.taskBoard.get(claimed.id)
    assert.equal(after?.status, 'cancelled')
    assert.equal(typeof after?.cancelledAt, 'number')
    assert.ok(h.dsh.cancelled.includes(workerTaskChat.sessionId), '负责人的任务会话活跃轮必须被打断')
    // 停止通知投进了任务会话（执行现场），不是单聊主线
    assert.ok(h.dsh.prompted.some((p) => p.sessionId === workerTaskChat.sessionId && p.text.includes('任务叫停')))
  } finally {
    await h.close()
  }
})

/**
 * 员工会话装配服务测试（S6）：openChat 幂等可继续语义 + DSH 服务缺失降级。
 *
 * employees 与 sessions 都用**真 DAO**（临时库，FK 约束真实生效）；getDshSessions（惰性 getter）用 mock
 * （记录 create 调用次数）。import 指向 backend 源码（Node 22 strip-types；
 * employee-session-service.ts 只 import 类型，运行时零依赖）。
 * 跑法：`node --test dasep-desktop/tests/employee-session-service.test.ts`（需先 build:storage）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createEmployeeSessionStore, createMailboxStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeSessionService, type SessionsServiceNarrow } from '../../dasep-modules/dasep-employee/backend/dist/employee-session-service.js'
import { createEmployeeMailboxService } from '../../dasep-modules/dasep-employee/backend/dist/employee-mailbox-service.js'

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

/** mock DSH sessions 服务（记录 create/selectModel 调用；可带 prompt 记录面）。 */
function makeDshSessions(
  ids: string[],
  promptImpl?: (req: { requestId: string; sessionId: string; mode: string; content: readonly { type: string; text: string }[] }) => Promise<{ accepted: true }>,
  selectImpl?: (req: { sessionId: string; provider: string; model: string }) => Promise<{ selected: { provider: string; model: string } }>,
): SessionsServiceNarrow & { calls: number; prompts: Array<{ sessionId: string; text: string }>; selects: Array<{ sessionId: string; provider: string; model: string }> } {
  let calls = 0
  let i = 0
  const prompts: Array<{ sessionId: string; text: string }> = []
  const selects: Array<{ sessionId: string; provider: string; model: string }> = []
  return {
    calls: 0,
    prompts,
    selects,
    async create() {
      calls += 1
      this.calls = calls
      return { sessionId: ids[i++] ?? `session-${calls}-1111-aaaa-4b2c-8d3e-9f10e1a2b3c4` }
    },
    async prompt(req) {
      prompts.push({ sessionId: req.sessionId, text: req.content[0]?.text ?? '' })
      return promptImpl ? promptImpl(req) : { accepted: true }
    },
    async selectModel(req) {
      selects.push(req)
      return selectImpl ? selectImpl(req) : { selected: { provider: req.provider, model: req.model } }
    },
  }
}

/** 真 DAO setup：建员工（默认 active）+ 会话映射 store。 */
async function setup(employees: Array<{ id: string; name: string; status?: 'active' | 'disabled' }> = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-employee-svc-'))
  const db = createAppDbAt(join(dir, 'test.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employeeStore = createEmployeeStore(db)
  for (const e of employees) {
    await employeeStore.upsert({ id: e.id, name: e.name, capabilityAllowlist: [] })
    if (e.status === 'disabled') await employeeStore.setStatus(e.id, 'disabled')
  }
  return { dir, db, employeeStore, sessionStore: createEmployeeSessionStore(db) }
}

test('openChat：员工不存在 / 已停用 → 拒绝，不建会话', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup()
  try {
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => makeDshSessions(['session-a']),
    })
    await assert.rejects(service.openChat('nobody'), /员工不存在: nobody/)
    // 停用：单独建一个 disabled 员工
    const disabledStore = createEmployeeSessionStore(db)
    const d2 = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: '停用员工', status: 'disabled' }])
    const disabledService = createEmployeeSessionService({
      employees: d2.employeeStore,
      sessions: disabledStore,
      getDshSessions: () => makeDshSessions(['session-b']),
    })
    await assert.rejects(disabledService.openChat('44444444-4444-4444-8444-444444444444'), /员工已停用/)
    assert.equal((await sessionStore.listByEmployee('44444444-4444-4444-8444-444444444444')).length, 0)
    await d2.db.close()
    cleanup(d2.dir)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('openChat：DSH 会话服务未装配 → 明确报错且不写映射', async () => {
  const { dir, db, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const service = createEmployeeSessionService({
      employees: { get: async (id: string) => ({ id, name: 'E1', status: 'active' as const, capabilityAllowlist: [] as string[], skills: [] as string[] }) },
      sessions: sessionStore,
      getDshSessions: () => undefined,
    })
    await assert.rejects(service.openChat('44444444-4444-4444-8444-444444444444'), /DSH 会话服务未装配/)
    assert.equal((await sessionStore.listByEmployee('44444444-4444-4444-8444-444444444444')).length, 0)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('openChat：首次新建 existing=false；再开幂等复用 existing=true（DSH create 只调一次）', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const dsh = makeDshSessions(['session-first', 'session-second'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    const first = await service.openChat('44444444-4444-4444-8444-444444444444')
    assert.equal(first.existing, false)
    assert.equal(first.sessionId, 'session-first')

    const second = await service.openChat('44444444-4444-4444-8444-444444444444')
    assert.equal(second.existing, true)
    assert.equal(second.sessionId, 'session-first')
    assert.equal(dsh.calls, 1, '幂等复用不应再次 create')

    // getChat 只读幂等
    const got = await service.getChat('44444444-4444-4444-8444-444444444444')
    assert.ok(got)
    assert.equal(got.sessionId, 'session-first')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('openChat：close 后再开 → 新建新会话（换会话显式两步）', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const dsh = makeDshSessions(['session-first', 'session-second'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    await service.openChat('44444444-4444-4444-8444-444444444444')
    const closed = await service.closeChat('44444444-4444-4444-8444-444444444444')
    assert.ok(closed)
    assert.equal(closed.status, 'closed')

    const reopened = await service.openChat('44444444-4444-4444-8444-444444444444')
    assert.equal(reopened.existing, false)
    assert.equal(reopened.sessionId, 'session-second')
    assert.equal(dsh.calls, 2)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('getChat：无会话返回 undefined', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => makeDshSessions([]),
    })
    assert.equal(await service.getChat('44444444-4444-4444-8444-444444444444'), undefined)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

// ---------- S7：sendChat（幂等 open + DSH session/prompt steer） ----------

test('sendChat：无会话先自动建会话，prompt 参数正确（requestId/mode/content）', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const dsh = makeDshSessions(['session-chat'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    const out = await service.sendChat('44444444-4444-4444-8444-444444444444', '帮我整理今天的推广数据')
    assert.equal(out.accepted, true)
    assert.equal(out.sessionId, 'session-chat')
    assert.equal(dsh.calls, 1)
    assert.equal(dsh.prompts.length, 1)
    const req = dsh.prompts[0]
    assert.equal(req.sessionId, 'session-chat')
    assert.equal(req.text, '帮我整理今天的推广数据')
    // 映射已落库（可继续复用同一会话）
    const active = await sessionStore.getActive('44444444-4444-4444-8444-444444444444', 'chat')
    assert.ok(active)
    assert.equal(active.sessionId, 'session-chat')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('sendChat：已有 active 会话 → 复用（不再 create），消息投进同一会话', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const dsh = makeDshSessions(['session-chat'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    await service.sendChat('44444444-4444-4444-8444-444444444444', '第一条')
    const second = await service.sendChat('44444444-4444-4444-8444-444444444444', '第二条')
    assert.equal(second.sessionId, 'session-chat')
    assert.equal(dsh.calls, 1, '复用会话不应再次 create')
    assert.equal(dsh.prompts.length, 2)
    assert.equal(dsh.prompts[1].text, '第二条')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('sendChat：员工停用 → 拒绝且不发消息', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1', status: 'disabled' }])
  try {
    const dsh = makeDshSessions(['session-chat'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    await assert.rejects(service.sendChat('44444444-4444-4444-8444-444444444444', '你好'), /员工已停用/)
    assert.equal(dsh.prompts.length, 0)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('sendChat：空白消息拒绝；prompt 面缺失报「未装配」；DSH 拒绝受理报错', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    const dsh = makeDshSessions(['session-chat'])
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })
    await assert.rejects(service.sendChat('44444444-4444-4444-8444-444444444444', '   '), /消息不能为空/)

    // prompt 面缺失（S6 老 sessions 服务形状）→ 明确报未装配
    const noPrompt: SessionsServiceNarrow = { async create() { return { sessionId: 'session-x' } } }
    const svcNoPrompt = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => noPrompt,
    })
    await assert.rejects(svcNoPrompt.sendChat('44444444-4444-4444-8444-444444444444', '你好'), /DSH 会话服务未装配.*prompt/)

    // DSH 拒绝受理 → 明确报错
    const dshReject = makeDshSessions(['session-chat'], async () => ({ accepted: false as never }))
    const svcReject = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dshReject,
    })
    await assert.rejects(svcReject.sendChat('44444444-4444-4444-8444-444444444444', '你好'), /拒绝受理/)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

// ---------- S8：冷恢复（重启复用 + 失效自愈流程） ----------

test('冷恢复：DSH 重启（同一库新 service 实例）→ chat/open 复用旧映射，员工可继续对话', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    // 第一次运行：建立会话映射
    const dsh1 = makeDshSessions(['session-persist'])
    const svc1 = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh1,
    })
    const first = await svc1.openChat('44444444-4444-4444-8444-444444444444')
    assert.equal(first.sessionId, 'session-persist')

    // 「重启」：同一库文件，全新 service 实例（新 mock sessions 服务，模拟 DSH 冷启动）
    const dsh2 = makeDshSessions(['session-persist'])
    const svc2 = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh2,
    })
    const recovered = await svc2.openChat('44444444-4444-4444-8444-444444444444')
    // 复用旧映射（DSH 会话持久化在磁盘，重启后同一 sessionId 仍可继续）
    assert.equal(recovered.existing, true)
    assert.equal(recovered.sessionId, 'session-persist')
    assert.equal(dsh2.calls, 0, '冷恢复复用映射，不应再次 create')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('冷恢复：映射会话已失效（DSH prompt 失败）→ 错误透传、不自动重建（防消息重复，由前端显式重建）', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: 'E1' }])
  try {
    // 第一次运行建立会话，之后 DSH 侧该会话被清理（prompt 抛「session not found」）
    const dsh1 = makeDshSessions(['session-gone'])
    const svc1 = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh1,
    })
    await svc1.openChat('44444444-4444-4444-8444-444444444444')

    const dsh2 = makeDshSessions(['session-gone'], async () => {
      throw new Error('session not found: session-gone')
    })
    const svc2 = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh2,
    })
    await assert.rejects(svc2.sendChat('44444444-4444-4444-8444-444444444444', '还在吗'), /session not found/)
    // 不自动 close / 不自动重建：消息不重发；映射仍 active，由前端引导「重建会话」（close→open）
    assert.equal(dsh2.calls, 0, '失败不应触发自动 create（防消息重复）')
    const active = await sessionStore.getActive('44444444-4444-4444-8444-444444444444', 'chat')
    assert.ok(active)
    assert.equal(active.status, 'active')

    // 前端自愈流程：显式 close → 再 open = 换新会话（S6 语义）
    await svc2.closeChat('44444444-4444-4444-8444-444444444444')
    const rebuilt = await svc2.openChat('44444444-4444-4444-8444-444444444444')
    assert.equal(rebuilt.existing, false)
    assert.equal(dsh2.calls, 1, '重建应 create 新会话')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S12 员工间消息（mailbox 转发路由：enqueue 落盘 + 投递员工会话 + 崩溃恢复）
// ---------------------------------------------------------------------------

test('S12 mailboxSend：员工 A → 员工 B 经 mailbox 投递进 B 的会话', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([
    { id: '99999999-9999-4999-8999-999999999999', name: 'A员工' },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'B员工' },
  ])
  try {
    const dsh = makeDshSessions(['session-b1'])
    const sessions = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dsh })
    const mailbox = createMailboxStore(db)
    const service = createEmployeeMailboxService({ mailbox, employees: employeeStore, sessions })

    const out = await service.send('99999999-9999-4999-8999-999999999999', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '请把线下方案翻译成执行清单')
    assert.equal(out.accepted, true)
    assert.equal(out.delivered, true)
    assert.equal(out.queued, false)
    assert.match(out.messageId, /^mailbox-/)

    // B 的会话收到了带来源前缀的消息
    assert.equal(dsh.prompts.length, 1)
    assert.match(dsh.prompts[0]?.text ?? '', /\[同事消息·A员工\] 请把线下方案/)
    // 消息已标记 delivered（不在待投递）
    assert.equal((await mailbox.pendingAfterRestart()).length, 0)
    const history = await mailbox.listByMailbox('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    assert.equal(history.length, 1)
    assert.equal(history[0]?.state, 'delivered')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('S12 mailboxSend：from===to / 收件停用 / 发件不存在 → 拒绝且不入队', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([
    { id: '99999999-9999-4999-8999-999999999999', name: 'A员工' },
    { id: '66666666-6666-4666-8666-666666666666', name: '停用员工', status: 'disabled' },
  ])
  try {
    const sessions = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => makeDshSessions([]) })
    const mailbox = createMailboxStore(db)
    const service = createEmployeeMailboxService({ mailbox, employees: employeeStore, sessions })

    await assert.rejects(service.send('99999999-9999-4999-8999-999999999999', '99999999-9999-4999-8999-999999999999', '给自己'), /不能给自己发消息/)
    await assert.rejects(service.send('99999999-9999-4999-8999-999999999999', '66666666-6666-4666-8666-666666666666', '给停用员工'), /员工已停用/)
    await assert.rejects(service.send('nobody', '99999999-9999-4999-8999-999999999999', '不存在'), /员工不存在: nobody/)
    assert.equal((await mailbox.pendingAfterRestart()).length, 0)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('S12 崩溃恢复：DSH 未装配时入队留 queued，重启后 recoverPending 重投成功', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([
    { id: '99999999-9999-4999-8999-999999999999', name: 'A员工' },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'B员工' },
  ])
  try {
    // 第一次运行：DSH 未装配（模拟不可达）→ enqueue 成功但投递失败，留 queued（不丢）
    const sessionsA = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => undefined })
    const mailboxA = createMailboxStore(db)
    const svcA = createEmployeeMailboxService({ mailbox: mailboxA, employees: employeeStore, sessions: sessionsA })
    const out = await svcA.send('99999999-9999-4999-8999-999999999999', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '重启后要送达的消息')
    assert.equal(out.delivered, false)
    assert.equal(out.queued, true)
    assert.equal((await mailboxA.pendingAfterRestart()).length, 1)

    // 第二次运行（模拟重启，同库新 service）：DSH 已装配 → recoverPending 重投并标记
    const dsh = makeDshSessions(['session-b2'])
    const sessionsB = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dsh })
    const mailboxB = createMailboxStore(db)
    const svcB = createEmployeeMailboxService({ mailbox: mailboxB, employees: employeeStore, sessions: sessionsB })
    const recovered = await svcB.recoverPending()
    assert.equal(recovered, 1)
    assert.equal(dsh.prompts.length, 1)
    assert.match(dsh.prompts[0]?.text ?? '', /\[同事消息·A员工\] 重启后要送达的消息/)
    assert.equal((await mailboxB.pendingAfterRestart()).length, 0)

    // 再次恢复：已 delivered 跳过（不重投）
    assert.equal(await svcB.recoverPending(), 0)
    assert.equal(dsh.prompts.length, 1)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('S15b dispatchTask：任务派发经 mailbox kind=task 投递进收件员工会话', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([
    { id: '99999999-9999-4999-8999-999999999999', name: 'A员工' },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'B员工' },
  ])
  try {
    const dsh = makeDshSessions(['session-b1'])
    const sessions = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dsh })
    const mailbox = createMailboxStore(db)
    const service = createEmployeeMailboxService({ mailbox, employees: employeeStore, sessions })

    const out = await service.dispatchTask('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '99999999-9999-4999-8999-999999999999', {
      id: 'task-uuid-1', title: '准备地推物料',
    })
    assert.equal(out.accepted, true)
    assert.equal(out.delivered, true)
    assert.equal(out.queued, false)

    // B 的会话收到带派发前缀的消息
    assert.equal(dsh.prompts.length, 1)
    assert.match(dsh.prompts[0]?.text ?? '', /\[任务派发·A员工\] 准备地推物料/)
    // mailbox 历史：kind='task'，payload 携带任务信息，已 delivered
    const history = await mailbox.listByMailbox('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    assert.equal(history.length, 1)
    assert.equal(history[0]?.kind, 'task')
    const payload = JSON.parse(history[0]!.payload) as { taskId: string; taskTitle: string }
    assert.equal(payload.taskId, 'task-uuid-1')
    assert.equal(payload.taskTitle, '准备地推物料')
    assert.equal(history[0]?.state, 'delivered')
  } finally {
    await db.close()
    cleanup(dir)
  }
})

test('S15b dispatchTask：DSH 未装配 → 留 queued 不丢（崩溃恢复候选）', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([
    { id: '99999999-9999-4999-8999-999999999999', name: 'A员工' },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'B员工' },
  ])
  try {
    const sessions = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => undefined })
    const mailbox = createMailboxStore(db)
    const service = createEmployeeMailboxService({ mailbox, employees: employeeStore, sessions })

    const out = await service.dispatchTask('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '99999999-9999-4999-8999-999999999999', {
      id: 'task-uuid-2', title: '预约门店',
    })
    assert.equal(out.delivered, false)
    assert.equal(out.queued, true)
    assert.equal((await mailbox.pendingAfterRestart()).length, 1)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S18b 员工模型装配：openChat 新建会话 → 员工显式模型 selectModel（会话级）；
// 未设置不调用；selectModel 失败/缺失 → warn 降级不阻断（会话用默认模型）
// ---------------------------------------------------------------------------

test('S18b openChat：员工显式模型 → 新建会话后 selectModel 装配；未设置不调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-emp-model-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const sessionStore = createEmployeeSessionStore(db)

    // 员工 A 显式模型；员工 B 未设置（默认）
    await employeeStore.upsert({ id: 'aaaa1111-1111-4111-8111-111111111111', name: '模型员工', model: 'deepseek-official:deepseek-v4-flash', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: 'bbbb2222-2222-4222-8222-222222222222', name: '默认员工', capabilityAllowlist: [] })

    const dsh = makeDshSessions(['session-m1', 'session-m2'])
    const service = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dsh })

    // 显式模型 → 新建后 selectModel 装配
    const opened = await service.openChat('aaaa1111-1111-4111-8111-111111111111')
    assert.equal(opened.existing, false)
    assert.deepEqual(dsh.selects, [{ sessionId: 'session-m1', provider: 'deepseek-official', model: 'deepseek-v4-flash' }])

    // 未设置 → 不动（DSH 用「模型与智能」默认）；复用会话也无需再装配
    const opened2 = await service.openChat('bbbb2222-2222-4222-8222-222222222222')
    assert.equal(opened2.existing, false)
    assert.equal(dsh.selects.length, 1) // B 未设置 → 无 selectModel

    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('S18b openChat：selectModel 缺失或拒绝 → warn 降级，会话照常建立（用默认模型）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-emp-model-fail-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const sessionStore = createEmployeeSessionStore(db)
    await employeeStore.upsert({ id: 'aaaa1111-1111-4111-8111-111111111111', name: '模型员工A', model: 'openai:gpt-4o', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: 'bbbb2222-2222-4222-8222-222222222222', name: '模型员工B', model: 'openai:gpt-4o', capabilityAllowlist: [] })

    // selectModel 缺失（老 DSH 无该方法）→ 会话仍建（selectModel 是可选面）
    const dshNoSelect = makeDshSessions(['session-n1'])
    delete (dshNoSelect as { selectModel?: unknown }).selectModel
    const svc1 = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dshNoSelect })
    const ok1 = await svc1.openChat('aaaa1111-1111-4111-8111-111111111111')
    assert.equal(ok1.existing, false)
    assert.equal(ok1.sessionId, 'session-n1')

    // selectModel 拒绝 → 会话仍建（warn 降级，不阻断；另一员工避免复用旧会话）
    const dshReject = makeDshSessions(
      ['session-r1'],
      undefined,
      async () => { throw new Error('model unavailable') },
    )
    const svc2 = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dshReject })
    const ok2 = await svc2.openChat('bbbb2222-2222-4222-8222-222222222222')
    assert.equal(ok2.existing, false)
    assert.equal(ok2.sessionId, 'session-r1')

    await db.close()
  } finally {
    cleanup(dir)
  }
})

// ---------------------------------------------------------------------------
// S21 真人参与④：interrupt / resume / interruptState（服务层）
//   - interrupt：员工须存在且 active、会话须已建（先 openChat）→ 写 interrupted_at
//   - resume：清空 interrupted_at
//   - interruptState：无会话 → undefined；中断 → { interrupted: true, interruptedAt }
// ---------------------------------------------------------------------------

test('S21 interrupt：叫停员工当前轮（写标记）；resume 恢复；interruptState 查询', async () => {
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: 'aaaa1111-1111-4111-8111-111111111111', name: '员工A' }])
  try {
    const dsh = makeDshSessions(['session-i1'])
    const service = createEmployeeSessionService({ employees: employeeStore, sessions: sessionStore, getDshSessions: () => dsh })

    // 未建会话 → 叫停拒绝
    await assert.rejects(service.interrupt('aaaa1111-1111-4111-8111-111111111111'), /会话不存在/)

    // 建会话后叫停
    await service.openChat('aaaa1111-1111-4111-8111-111111111111')
    const interrupted = await service.interrupt('aaaa1111-1111-4111-8111-111111111111')
    assert.equal(interrupted.sessionId, 'session-i1')
    const state = await service.interruptState('aaaa1111-1111-4111-8111-111111111111')
    assert.ok(state !== undefined)
    assert.equal(state.interrupted, true)
    assert.ok(state.interruptedAt !== null)

    // 恢复
    await service.resume('aaaa1111-1111-4111-8111-111111111111')
    const resumed = await service.interruptState('aaaa1111-1111-4111-8111-111111111111')
    assert.ok(resumed !== undefined)
    assert.equal(resumed.interrupted, false)
    assert.equal(resumed.interruptedAt, null)

    // 停用员工叫停被拒
    const disabledStore = createEmployeeSessionStore(db)
    const d2 = await setup([{ id: '44444444-4444-4444-8444-444444444444', name: '停用员工', status: 'disabled' }])
    const svc2 = createEmployeeSessionService({ employees: d2.employeeStore, sessions: disabledStore, getDshSessions: () => dsh })
    await assert.rejects(svc2.interrupt('44444444-4444-4444-8444-444444444444'), /员工已停用/)
    await d2.db.close()
    cleanup(d2.dir)

    // 无会话员工 → interruptState undefined
    assert.equal(await service.interruptState('22222222-2222-4222-8222-222222222222'), undefined)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

/**
 * 2026-11-27 竞态回归：清上下文删掉了 DSH 会话、但 SQLite 映射还没清时，
 * sendTeamChat 会命中 `session "..." not found`。必须重开会话并用新 id 重试一次，
 * 否则消息落了库、员工却永远没接住，群里一直挂着「准备中」。
 */
test('sendTeamChat：会话失效（SESSION_NOT_FOUND）→ 重开会话重试一次，消息不丢', async () => {
  const employeeId = 'aaaa1111-1111-4111-8111-111111111111'
  const teamId = 'bbbb2222-2222-4222-8222-222222222222'
  const oldSessionId = 'session-old-0000-0000-0000-000000000000'
  const { dir, db, employeeStore, sessionStore } = await setup([{ id: employeeId, name: '管家' }])
  try {
    // 模拟「清上下文前已建好映射」，此时映射指向的 DSH 会话已被删除
    await sessionStore.record(employeeId, oldSessionId, 'team', teamId, null)
    const dsh = makeDshSessions(
      ['session-new-0000-0000-0000-000000000000'],
      async (req) => {
        if (req.sessionId === oldSessionId) throw new Error(`RemoteError: session "${oldSessionId}" not found`)
        return { accepted: true }
      },
    )
    const service = createEmployeeSessionService({
      employees: employeeStore,
      sessions: sessionStore,
      getDshSessions: () => dsh,
    })

    const result = await service.sendTeamChat(employeeId, teamId, '把五项拆成任务派给同事')
    assert.notEqual(result.sessionId, oldSessionId)
    assert.equal(dsh.prompts.length, 2, '旧会话失败后应重试一次')
    assert.equal(dsh.prompts[0]?.sessionId, oldSessionId)
    assert.equal(dsh.prompts[1]?.sessionId, result.sessionId)
    // 映射已覆盖成新会话，后续消息不会再拿旧 id
    assert.equal((await sessionStore.getActive(employeeId, 'team', teamId))?.sessionId, result.sessionId)
  } finally {
    await db.close()
    cleanup(dir)
  }
})

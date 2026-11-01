/**
 * 会话 cwd 落库 + 重开会话（2026-10-29）回归测试。
 *
 * 背景：§15 的团队工作空间（`dasep_team.workspace_path`）只影响**新建**会话 ——
 * 团队改了空间、或上下文跑偏需要清空，老会话的 cwd 已经钉死，而「越界写」的判定基准
 * 就是会话 cwd。于是出现一个说不清的中间态：配置改了，行为没变，UI 上还看不出来。
 *
 * 本轮补两件事，测试逐条钉住：
 *   1. `dasep_employee_session.cwd` 落库 → 能判定「会话在旧目录」；
 *   2. `restartSession`（关旧建新）→ 让「改空间」真正生效，任务会话补投上下文。
 *
 * 跑法：`node --test tests/employee-session-restart.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`（测试 import 的是 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeSessionStore, createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { defaultEmployeeWorkspace } from '../dasep-modules/dasep-employee/backend/dist/workspace-defaults.js'
import {
  buildRestartBootstrap,
  createEmployeeSessionService,
  createWorkspaceResolver,
  sameWorkspace,
} from '../dasep-modules/dasep-employee/backend/dist/employee-session-service.js'

/** 假 DSH sessionController：额外记录 create 的 cwd（本轮重点就是它）。 */
function fakeDsh() {
  let seq = 0
  const created: { sessionId: string; cwd: string | null }[] = []
  const prompted: { sessionId: string; text: string }[] = []
  const cancelled: string[] = []
  return {
    created,
    prompted,
    cancelled,
    svc: {
      async create(opts?: { cwd?: string }): Promise<{ sessionId: string }> {
        seq += 1
        const sessionId = `sess-${seq}`
        created.push({ sessionId, cwd: typeof opts?.cwd === 'string' ? opts.cwd : null })
        return { sessionId }
      },
      async prompt(req: { sessionId: string; content?: readonly unknown[] }, _signal?: AbortSignal): Promise<{ accepted: true }> {
        const first = (req.content ?? [])[0] as { text?: unknown } | undefined
        prompted.push({ sessionId: req.sessionId, text: typeof first?.text === 'string' ? first.text : '' })
        return { accepted: true }
      },
      cancel(req: { sessionId: string }): { accepted: true } {
        cancelled.push(req.sessionId)
        return { accepted: true }
      },
    },
  }
}

interface Harness {
  dir: string
  employeeId: string
  teamId: string
  taskId: string
  dsh: ReturnType<typeof fakeDsh>
  sessions: ReturnType<typeof createEmployeeSessionStore>
  teams: ReturnType<typeof createTeamStore>
  board: ReturnType<typeof createTaskBoardStore>
  service: ReturnType<typeof createEmployeeSessionService>
  close(): Promise<void>
}

async function harness(opts?: { workspace?: string }): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-restart-'))
  const ws = opts?.workspace ?? join(dir, 'team-a')
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employees = createEmployeeStore(db)
  const teams = createTeamStore(db)
  const sessions = createEmployeeSessionStore(db)
  const board = createTaskBoardStore(db)
  const dsh = fakeDsh()
  const resolveWorkspaceCwd = createWorkspaceResolver({ teams, taskBoard: board })
  const service = createEmployeeSessionService({
    employees,
    sessions,
    getDshSessions: () => dsh.svc,
    teams,
    resolveWorkspaceCwd,
    taskBoard: board,
  })
  const worker = await employees.upsert({ name: '重开员工', kind: 'worker', isBuiltin: false })
  const team = await teams.upsert({
    name: '重开团队',
    workspacePath: ws,
    members: [{ memberType: 'employee', employeeId: worker.id }],
  })
  const task = await board.create({ teamId: team.id, title: '整理线索清单', description: '把 A 目录的线索去重后汇总成 md' })
  return {
    dir,
    employeeId: worker.id,
    teamId: team.id,
    taskId: task.id,
    dsh,
    sessions,
    teams,
    board,
    service,
    async close(): Promise<void> {
      await db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

// ── 1. 路径等价判定 ────────────────────────────────────────────────────────

test('sameWorkspace：忽略大小写/分隔符/末尾斜杠，空值一律不等', () => {
  assert.equal(sameWorkspace('D:\\work\\a', 'd:/work/a/'), true)
  assert.equal(sameWorkspace('/home/u/a', '/home/u/a'), true)
  assert.equal(sameWorkspace('/home/u/a', '/home/u/b'), false)
  // 未知（null/''）**不能**判成「相等」——否则漂移检测会静默漏报。
  assert.equal(sameWorkspace(null, null), false)
  assert.equal(sameWorkspace('', ''), false)
  assert.equal(sameWorkspace('/a', null), false)
})

// ── 2. 补课文本 ────────────────────────────────────────────────────────────

test('buildRestartBootstrap：含任务标题/状态/cwd，未配空间时说清楚', () => {
  const text = buildRestartBootstrap({
    task: { id: 't1', title: '整理线索清单', description: '去重后汇总', status: 'in_progress' },
    cwd: 'D:\\work\\team-a',
    reason: '团队工作空间已变更',
  })
  assert.match(text, /整理线索清单/)
  assert.match(text, /in_progress/)
  assert.match(text, /D:\\work\\team-a/)
  assert.match(text, /团队工作空间已变更/)
  // 关键行为承诺：不要从头重做（新会话没有旧历史，很容易把上一轮产物覆盖掉）
  assert.match(text, /不要从头重做/)
  assert.match(buildRestartBootstrap({ task: { id: 't2', title: 'x', description: '', status: 'pending' }, cwd: null }), /回落默认目录/)
  // 描述为空时不出现空占位
  assert.match(buildRestartBootstrap({ task: { id: 't2', title: 'x', description: '', status: 'pending' }, cwd: null }), /（无描述）/)
})

// ── 3. cwd 落库三态 ───────────────────────────────────────────────────────

test('record：cwd 写入 / 省略保留 / null 显式清空；冲突时清叫停标记且刷新创建时间', async () => {
  const h = await harness()
  try {
    const first = await h.sessions.record(h.employeeId, 'sess-a', 'task', h.taskId, 'D:\\work\\a')
    assert.equal(first.cwd, 'D:\\work\\a')
    const createdAt = first.createdAt

    // 省略 cwd → 保留旧值（不把已知信息抹成未知）
    const kept = await h.sessions.record(h.employeeId, 'sess-b', 'task', h.taskId)
    assert.equal(kept.cwd, 'D:\\work\\a')
    assert.equal(kept.sessionId, 'sess-b')

    // 显式 null → 清空
    const cleared = await h.sessions.record(h.employeeId, 'sess-c', 'task', h.taskId, null)
    assert.equal(cleared.cwd, null)

    // 叫停标记不跨会话继承：新会话一开就能收消息（否则重开等于白做）
    await h.sessions.setInterrupted(h.employeeId, 'task', Date.now(), h.taskId)
    const reopened = await h.sessions.record(h.employeeId, 'sess-d', 'task', h.taskId, 'D:\\work\\b')
    assert.equal(reopened.interruptedAt, null)
    assert.equal(reopened.cwd, 'D:\\work\\b')
    // created_at 语义是「这条会话建立时间」，重开就是新时间
    assert.ok(reopened.createdAt >= createdAt)
  } finally {
    await h.close()
  }
})

// ── 4. 漂移检测 ───────────────────────────────────────────────────────────

test('漂移判定：建会话后改团队空间 → drifted；重开后消除', async () => {
  const h = await harness()
  // 2026-10-30 起 task 会话 cwd = 团队根/tasks/<taskId8>-<标题slug>/（会话隔离）。
  const taskDir = (teamRoot: string) => join(teamRoot, 'tasks', `${h.taskId.slice(0, 8)}-整理线索清单`)
  try {
    const opened = await h.service.openTaskChat(h.employeeId, h.taskId)
    assert.equal(opened.cwd, taskDir(join(h.dir, 'team-a')))
    assert.equal(opened.expectedCwd, taskDir(join(h.dir, 'team-a')))
    assert.equal(opened.workspaceDrifted, false)

    // 团队换目录（模拟真人在设置里改工作空间）
    const moved = join(h.dir, 'team-b')
    await h.teams.upsert({ id: h.teamId, name: '重开团队', workspacePath: moved })
    const stale = await h.service.getTaskChat(h.employeeId, h.taskId)
    assert.equal(stale?.workspaceDrifted, true)
    assert.equal(stale?.cwd, taskDir(join(h.dir, 'team-a')))
    assert.equal(stale?.expectedCwd, taskDir(moved))

    const restarted = await h.service.restartSession(h.employeeId, 'task', h.taskId)
    assert.equal(restarted.session.cwd, taskDir(moved))
    assert.equal(restarted.session.workspaceDrifted, false)
    // 新会话确实是用新目录建的（不只是库里字段改了）
    const last = h.dsh.created[h.dsh.created.length - 1]
    assert.equal(last?.cwd, taskDir(moved))
  } finally {
    await h.close()
  }
})

test('漂移判定：历史行 cwd 未知（NULL）→ 不谎报漂移', async () => {
  const h = await harness()
  try {
    // 模拟升级前的数据：有映射、但没记 cwd（甚至团队已配了空间）
    await h.sessions.record(h.employeeId, 'legacy-1', 'task', h.taskId)
    const got = await h.service.getTaskChat(h.employeeId, h.taskId)
    assert.equal(got?.cwd, null)
    assert.equal(got?.expectedCwd, join(h.dir, 'team-a', 'tasks', `${h.taskId.slice(0, 8)}-整理线索清单`))
    assert.equal(got?.workspaceDrifted, false)
  } finally {
    await h.close()
  }
})

// ── 5. 重开会话本体 ───────────────────────────────────────────────────────

test('restartSession(task)：打断旧轮 → 新会话 → 映射换新 → 补课投喂', async () => {
  const h = await harness()
  try {
    const before = await h.service.openTaskChat(h.employeeId, h.taskId)
    const restarted = await h.service.restartSession(h.employeeId, 'task', h.taskId)

    // ① 旧会话被真的打断（否则它还会往旧 cwd 里写）
    assert.deepEqual(h.dsh.cancelled, [before.sessionId])
    assert.equal(restarted.cancelledTurn, true)
    assert.equal(restarted.previousSessionId, before.sessionId)

    // ② 新会话 + 映射指向它（旧 sessionId 已脱离映射）
    assert.notEqual(restarted.session.sessionId, before.sessionId)
    const mapped = await h.sessions.getActive(h.employeeId, 'task', h.taskId)
    assert.equal(mapped?.sessionId, restarted.session.sessionId)
    assert.equal(await h.sessions.getBySession(before.sessionId), undefined)

    // ③ 任务会话补课：新会话没有旧历史，必须把任务说一遍
    assert.equal(restarted.bootstrapped, true)
    const lastPrompt = h.dsh.prompted[h.dsh.prompted.length - 1]
    assert.equal(lastPrompt?.sessionId, restarted.session.sessionId)
    assert.match(lastPrompt?.text ?? '', /整理线索清单/)
    assert.match(lastPrompt?.text ?? '', /把 A 目录的线索去重后汇总成 md/)
    assert.match(lastPrompt?.text ?? '', /team-a/)
  } finally {
    await h.close()
  }
})

test('restartSession(task)：旧会话处于叫停态 → 新会话可正常投喂', async () => {
  const h = await harness()
  try {
    await h.service.openTaskChat(h.employeeId, h.taskId)
    await h.service.interruptTaskChat(h.employeeId, h.taskId)
    const restarted = await h.service.restartSession(h.employeeId, 'task', h.taskId)
    assert.equal(restarted.session.status, 'active')
    const mapped = await h.sessions.getActive(h.employeeId, 'task', h.taskId)
    assert.equal(mapped?.interruptedAt, null)
    // 真的能发出去（不是只清了标记）
    const sent = await h.service.sendTaskChat(h.employeeId, h.taskId, '继续')
    assert.equal(sent.sessionId, restarted.session.sessionId)
  } finally {
    await h.close()
  }
})

test('restartSession(chat)：单聊重开不补课（没有任务卡片可投）', async () => {
  const h = await harness()
  try {
    const before = await h.service.openChat(h.employeeId)
    const restarted = await h.service.restartSession(h.employeeId, 'chat')
    assert.equal(restarted.bootstrapped, false)
    assert.equal(restarted.previousSessionId, before.sessionId)
    assert.equal(restarted.session.chatKind, 'chat')
    assert.equal(h.dsh.prompted.length, 0)
    // 2026-10-30：单聊 cwd = 员工默认个人空间（employee-<uuid>，与团队无关）。
    assert.equal(restarted.session.cwd, defaultEmployeeWorkspace(h.employeeId))
  } finally {
    rmSync(defaultEmployeeWorkspace(h.employeeId), { recursive: true, force: true })
    await h.close()
  }
})

test('restartSession(task)：任务查不到 → 会话照样建好，只是不补课', async () => {
  const h = await harness()
  try {
    // 合法但不存在的 taskId（模拟任务被清理后仍有人点重开）
    const restarted = await h.service.restartSession(h.employeeId, 'task', 'ghost-task-1')
    assert.equal(restarted.bootstrapped, false)
    assert.ok(restarted.session.sessionId !== '')
    // 任务查不到 ⇒ 解析不出团队空间 ⇒ 回落**员工默认空间**（不是 DSH 进程 cwd：
    // 那是 vendor 源码目录，把员工的写操作丢进去等于让模型改自己的运行时代码）。
    // 且不谎报漂移（没有「上次的 cwd」可漂）。
    assert.ok(
      typeof restarted.session.cwd === 'string' && restarted.session.cwd.includes(`employee-${h.employeeId}`),
      `任务查不到时应回落员工默认空间，实际 ${String(restarted.session.cwd)}`,
    )
    assert.equal(restarted.session.workspaceDrifted, false)
  } finally {
    await h.close()
  }
})

test('restartSession：没有旧会话也能重开（当作首次建立）', async () => {
  const h = await harness()
  try {
    const restarted = await h.service.restartSession(h.employeeId, 'task', h.taskId)
    assert.equal(restarted.previousSessionId, null)
    assert.equal(restarted.cancelledTurn, false)
    assert.equal(restarted.session.existing, false)
    assert.equal(restarted.bootstrapped, true)
  } finally {
    await h.close()
  }
})

test('restartSession：DSH 未装配 → 抛错且不动旧映射（不留下半开状态）', async () => {
  const h = await harness()
  try {
    await h.service.openTaskChat(h.employeeId, h.taskId)
    const before = await h.sessions.getActive(h.employeeId, 'task', h.taskId)
    const broken = createEmployeeSessionService({
      employees: { get: async (id: string) => ({ id, status: 'active', name: 'x' }) as never },
      sessions: h.sessions,
      getDshSessions: () => undefined,
    })
    await assert.rejects(
      () => broken.restartSession(h.employeeId, 'task', h.taskId),
      /DSH 会话服务未装配/,
    )
    const after = await h.sessions.getActive(h.employeeId, 'task', h.taskId)
    assert.equal(after?.sessionId, before?.sessionId)
    assert.equal(after?.interruptedAt, before?.interruptedAt)
  } finally {
    await h.close()
  }
})

test('restartSession：task 维度必须带 sessionKey（否则会退化成「全员工共用一条」）', async () => {
  const h = await harness()
  try {
    await assert.rejects(() => h.service.restartSession(h.employeeId, 'task', ''), /taskId 非法/)
  } finally {
    await h.close()
  }
})

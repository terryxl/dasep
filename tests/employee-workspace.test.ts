/**
 * 团队工作空间（workspace_path）回归测试。
 *
 * 背景：员工会话一直是 `dsh.create({})` → cwd 回落 **DSH 进程 cwd**（dev 下是
 * `vendor/deepseek-harness`），而 DSH 的沙箱可写边界 = 会话 cwd ⇒「团队文件写在哪」
 * 没有答案，「越界写」的判定基准本身是错的。
 *
 * 2026-10-30 起口径升级为「默认空间 + 会话隔离」（workspace-defaults.ts）：
 *   - `task` 会话：**每任务一个子目录** `<团队根>/tasks/<taskId8>-<标题slug>/`（产物隔离）；
 *   - `team` 会话：团队共享区 `<团队根>/shared/`；
 *   - `chat`/`test` 会话：员工自己的默认空间 `~/.dasep/workspaces/employee-<员工UUID>/`
 *     （用户口径：用 UUID 不用中文名）；
 *   - 团队根 = 手配 workspace_path 优先，没配 → 默认 `team-<名slug>/`。
 *
 * 跑法：`node --test tests/employee-workspace.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`。
 * ⚠️ 涉及「默认空间」的用例会真实落在 `~/.dasep/workspaces/` 下，用例内负责清理。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { createWorkspaceResolver } from '../dasep-modules/dasep-employee/backend/dist/employee-session-service.js'
import { buildCollabProtocolSection, checkTeamFormArgs } from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'
import { defaultEmployeeWorkspace, defaultTeamWorkspace, workspacesRoot } from '../dasep-modules/dasep-employee/backend/dist/workspace-defaults.js'

/** 建一个临时库 + 三个 store（每个用例独立目录，避免相互污染）。 */
async function withDb<T>(fn: (ctx: {
  employees: ReturnType<typeof createEmployeeStore>
  teams: ReturnType<typeof createTeamStore>
  board: ReturnType<typeof createTaskBoardStore>
  dir: string
}) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-workspace-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    return await fn({
      employees: createEmployeeStore(db),
      teams: createTeamStore(db),
      board: createTaskBoardStore(db),
      dir,
    })
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('团队工作空间：落库 + 合并语义（不传保留，空串/null 清除）', async () => {
  await withDb(async ({ teams, dir }) => {
    const ws = join(dir, 'team-a')
    const created = await teams.upsert({ name: '空间测试队', workspacePath: ws })
    assert.equal(created.workspacePath, ws)
    // 读回一致（list/get 都走同一行映射）
    const readBack = await teams.get(created.id)
    assert.equal(readBack?.workspacePath, ws)

    // 不传 → 保留旧值（合并更新语义：别的字段改名不该把空间抹掉）
    const renamed = await teams.upsert({ id: created.id, name: '空间测试队2' })
    assert.equal(renamed.workspacePath, ws)

    // 显式空串 → 清除
    const cleared = await teams.upsert({ id: created.id, name: '空间测试队2', workspacePath: '' })
    assert.equal(cleared.workspacePath, null)

    // 再显式设回（null 也等价于清除）
    const again = await teams.upsert({ id: created.id, name: '空间测试队2', workspacePath: ws })
    assert.equal(again.workspacePath, ws)
    const nulled = await teams.upsert({ id: created.id, name: '空间测试队2', workspacePath: null })
    assert.equal(nulled.workspacePath, null)
  })
})

test('历史库补列：老 dasep_team 没有 workspace_path → ensure 后自动 ALTER 出来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-workspace-legacy-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    // 模拟 2026-10-29 之前的库：把列删掉（ensure 的首建分支有 dasep_employee 守卫，
    // 只造 team 表会走「全新库」路径 —— 那条路径本来就带新列，测不出补列逻辑）。
    await db.exec('ALTER TABLE dasep_team DROP COLUMN workspace_path')
    const before = await db.query<{ name: string }>('PRAGMA table_info(dasep_team)')
    assert.equal(before.some((c) => c.name === 'workspace_path'), false, '前置：旧表确实没有该列')

    await ensureDigitalEmployeeSchema(db)

    const after = await db.query<{ name: string }>('PRAGMA table_info(dasep_team)')
    assert.equal(after.some((c) => c.name === 'workspace_path'), true, 'ensure 后必须补出 workspace_path')
    // 再跑一次保持幂等（不抛、列不重复）
    await ensureDigitalEmployeeSchema(db)
    const again = await db.query<{ name: string }>('PRAGMA table_info(dasep_team)')
    assert.equal(again.filter((c) => c.name === 'workspace_path').length, 1)
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolve：任务会话 = 任务所属群的**群级工作空间（团队根）**（2026-11-27 口径），目录自动建', async () => {
  await withDb(async ({ employees, teams, board, dir }) => {
    const worker = await employees.upsert({ name: '空间员工', kind: 'worker', isBuiltin: false })
    const ws = join(dir, 'nested', 'task-ws')
    const team = await teams.upsert({
      name: '任务空间队',
      members: [{ memberType: 'employee', employeeId: worker.id }],
      workspacePath: ws,
    })
    const task = await board.create({ teamId: team.id, title: '写报告', ownerId: worker.id })

    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    const cwd = await resolve(worker.id, 'task', task.id)
    // 用户口径：员工在群里（含任务会话），工作空间就是群级工作空间。
    // 与群聊会话完全同一根；写群根 / tasks/ / shared/ 都在沙箱边界内，不再弹「工作区之外」审批。
    assert.equal(cwd, ws, '任务会话 cwd 必须是任务所属群的群根')
    assert.equal(existsSync(ws), true, '目录必须被建出来（否则 DSH create 会失败）')

    // 任务不存在 → undefined（不猜，回落默认 cwd）
    assert.equal(await resolve(worker.id, 'task', 'no-such-task'), undefined)
  })
})

test('resolve：团队没配空间 → 任务会话也用默认 team-<名slug>/ 群根（用例内清理真实目录）', async () => {
  await withDb(async ({ employees, teams, board }) => {
    const worker = await employees.upsert({ name: '默认空间员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
      name: '默认空间队zyx',
      members: [{ memberType: 'employee', employeeId: worker.id }],
    })
    const task = await board.create({ teamId: team.id, title: '默认目录任务', ownerId: worker.id })

    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    const teamRoot = defaultTeamWorkspace('默认空间队zyx')
    try {
      const cwd = await resolve(worker.id, 'task', task.id)
      assert.equal(cwd, teamRoot)
      assert.equal(existsSync(cwd!), true)
    } finally {
      rmSync(teamRoot, { recursive: true, force: true })
    }
  })
})

test('resolve：chat 员工单聊 → employee-<员工UUID>/（默认个人空间，与团队无关）', async () => {
  await withDb(async ({ employees, teams }) => {
    const worker = await employees.upsert({ name: '单聊空间员工', kind: 'worker', isBuiltin: false })
    // 员工属于一个配了空间的团队 —— 新口径下单聊也**不借用**团队空间，用自己的 employee-<uuid>。
    await teams.upsert({ name: '单聊借用队', members: [{ memberType: 'employee', employeeId: worker.id }], workspacePath: join(mkdtempSync(join(tmpdir(), 'dasep-ws-')), 'ws') })

    const resolve = createWorkspaceResolver({ teams, taskBoard: undefined })
    const expected = defaultEmployeeWorkspace(worker.id)
    try {
      const cwd = await resolve(worker.id, 'chat', '')
      assert.equal(cwd, expected, '单聊 cwd = workspaces/employee-<uuid>')
      assert.equal(existsSync(expected), true)
    } finally {
      rmSync(expected, { recursive: true, force: true })
    }
  })
})

test('resolve：team 维度（群聊）→ 团队根（群工作区）', async () => {
  await withDb(async ({ teams, dir }) => {
    const ws = join(dir, 'group-ws')
    const team = await teams.upsert({ name: '群聊空间队', workspacePath: ws })
    const resolve = createWorkspaceResolver({ teams, taskBoard: undefined })
    const cwd = await resolve('anyone', 'team', team.id)
    // 2026-11-26 用户口径：群工作区 = 团队根。此前是 <团队根>/shared，
    // 导致模型往团队根写文件被沙箱判成「工作区之外」而白弹授权。
    assert.equal(cwd, ws)
    assert.equal(existsSync(ws), true)
  })
})

test('resolve：多群员工的任务会话只取任务所属群的根，不串到别的群（2026-11-27）', async () => {
  await withDb(async ({ employees, teams, board, dir }) => {
    const worker = await employees.upsert({ name: '多群员工', kind: 'worker', isBuiltin: false })
    const member = { memberType: 'employee' as const, employeeId: worker.id }
    const wsA = join(dir, 'team-a-ws')
    const wsB = join(dir, 'team-b-ws')
    const teamA = await teams.upsert({ name: 'A群', members: [member], workspacePath: wsA })
    const teamB = await teams.upsert({ name: 'B群', members: [member], workspacePath: wsB })
    const taskInB = await board.create({ teamId: teamB.id, title: '只属于B的活', ownerId: worker.id })

    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    try {
      assert.equal(await resolve(worker.id, 'task', taskInB.id), wsB, '任务会话取任务所属群 B 的根')
      assert.equal(await resolve(worker.id, 'team', teamA.id), wsA, '群聊会话取当前群 A 的根')
      assert.equal(await resolve(worker.id, 'chat', ''), defaultEmployeeWorkspace(worker.id), '单聊取个人空间')
    } finally {
      rmSync(defaultEmployeeWorkspace(worker.id), { recursive: true, force: true })
    }
  })
})

test('resolve：脏 workspace_path（相对路径）→ undefined（回落默认 cwd），task 维度同样拒', async () => {
  await withDb(async ({ employees, teams, board }) => {
    const worker = await employees.upsert({ name: '脏路径员工', kind: 'worker', isBuiltin: false })
    // store 层不校验路径（校验在 RPC / 工具契约层）；这里故意写脏值验 resolver 的兜底。
    const team = await teams.upsert({ name: '脏路径队', members: [{ memberType: 'employee', employeeId: worker.id }], workspacePath: 'relative/dir' })
    const task = await board.create({ teamId: team.id, title: '脏路径任务', ownerId: worker.id })
    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    assert.equal(await resolve(worker.id, 'task', task.id), undefined, 'join(相对根, tasks/…) 仍非绝对 → 拒')
  })
})

test('team_form 契约：workspacePath 必须是绝对路径（跨平台），不传就不落库', () => {
  const base = { goal: '做一份市场调研报告' }
  // 不传 → value 里没有 workspacePath（upsert 走「保留旧值」分支）
  const none = checkTeamFormArgs(base)
  assert.equal(none.ok, true)
  if (none.ok) assert.equal(none.value.workspacePath, undefined)

  // 绝对路径四种写法都收（Windows 盘符 / 正斜杠 / UNC / POSIX）
  for (const p of ['D:\\work\\team-a', 'D:/work/team-a', '\\\\server\\share\\team-a', '/home/me/team-a']) {
    const r = checkTeamFormArgs({ ...base, workspacePath: p })
    assert.equal(r.ok, true, `应接受绝对路径：${p}`)
    if (r.ok) assert.equal(r.value.workspacePath, p)
  }

  // 相对路径 / 裸目录名 → 拒（随进程 cwd 漂移等于没配）
  for (const p of ['team-a', './team-a', '../team-a']) {
    const r = checkTeamFormArgs({ ...base, workspacePath: p })
    assert.equal(r.ok, false, `应拒绝相对路径：${p}`)
  }
})

test('协作段：配了工作空间才写【团队工作空间】，且写明越界写会触发授权', () => {
  const base = { teams: ['测试队'], teammates: [] }
  const withWs = buildCollabProtocolSection({ ...base, workspacePath: 'D:\\work\\team-a' })
  assert.ok(withWs.text.includes('【团队工作空间】'))
  assert.ok(withWs.text.includes('触发授权'))

  const without = buildCollabProtocolSection(base)
  assert.ok(!without.text.includes('【团队工作空间】'))
})

test('协作段：私聊个人空间写【个人工作空间】，群会话写【团队工作空间】（2026-11-27）', () => {
  const base = { teams: ['测试队'], teammates: [] }
  const personal = buildCollabProtocolSection({
    ...base,
    workspacePath: 'D:\\work\\employee-abc',
    workspaceScope: 'personal',
  })
  assert.ok(personal.text.includes('【个人工作空间】D:\\work\\employee-abc'))
  assert.ok(!personal.text.includes('【团队工作空间】'))
  assert.ok(personal.text.includes('私聊'))

  const team = buildCollabProtocolSection({
    ...base,
    workspacePath: 'D:\\work\\team-a',
    workspaceScope: 'team',
  })
  assert.ok(team.text.includes('【团队工作空间】D:\\work\\team-a'))
  assert.ok(!team.text.includes('【个人工作空间】'))
})

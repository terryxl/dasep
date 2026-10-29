/**
 * 2026-10-29 团队工作空间（workspace_path）回归测试。
 *
 * 背景：员工会话一直是 `dsh.create({})` → cwd 回落 **DSH 进程 cwd**（dev 下是
 * `vendor/deepseek-harness`），而 DSH 的沙箱可写边界 = 会话 cwd ⇒「团队文件写在哪」
 * 没有答案，「越界写」的判定基准本身是错的。
 *
 * 本轮落三件事，测试逐条钉住：
 *   1. `dasep_team.workspace_path` 落库 + 合并语义（不传保留、''/null 清除）；
 *   2. 历史库幂等补列（老库没有该列 → ensure 后自动 ALTER）；
 *   3. `createWorkspaceResolver` 的口径：
 *      - `task` 会话按 `task.teamId` 取团队空间（并自动建目录）；
 *      - `chat` 会话只在「员工/Lead 的团队去重后恰好一个空间」时取，多个一律 undefined（不猜）；
 *      - 非绝对路径 → undefined（相对路径随进程 cwd 漂移 = 没配）。
 *
 * 跑法：`node --test tests/employee-workspace.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`。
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

test('resolve：任务会话按任务所属团队取空间，目录不存在时自动建', async () => {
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
    assert.equal(cwd, ws)
    assert.equal(existsSync(ws), true, '目录必须被建出来（否则 DSH create 会失败）')

    // 任务不存在 → undefined（不猜，回落默认 cwd）
    assert.equal(await resolve(worker.id, 'task', 'no-such-task'), undefined)
  })
})

test('resolve：chat 只在「恰好一个空间」时取；多团队不同空间一律 undefined', async () => {
  await withDb(async ({ employees, teams, board, dir }) => {
    const worker = await employees.upsert({ name: '多队员工', kind: 'worker', isBuiltin: false })
    const wsA = join(dir, 'team-a')
    const wsB = join(dir, 'team-b')
    await teams.upsert({ name: 'A 队', members: [{ memberType: 'employee', employeeId: worker.id }], workspacePath: wsA })

    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    assert.equal(await resolve(worker.id, 'chat', ''), wsA, '只有一个团队配了空间 → 用它')

    // 再加一个空间不同的团队 → 含糊，不猜
    await teams.upsert({ name: 'B 队', members: [{ memberType: 'employee', employeeId: worker.id }], workspacePath: wsB })
    assert.equal(await resolve(worker.id, 'chat', ''), undefined)

    // 第二个团队没配空间（唯一空间仍是 A）→ 仍可用 A
    const teamsB = createTeamStore // 保持引用，避免 lint 误判未使用
    void teamsB
    const bTeam = (await teams.list()).find((t) => t.name === 'B 队')
    assert.ok(bTeam !== undefined)
    await teams.upsert({ id: bTeam.id, name: 'B 队', workspacePath: '' })
    assert.equal(await resolve(worker.id, 'chat', ''), wsA)
  })
})

test('resolve：Lead 不在成员行里也能拿到团队空间（upsert 不自动写 members）', async () => {
  await withDb(async ({ employees, teams, board, dir }) => {
    const lead = await employees.upsert({ name: '空间Lead', kind: 'lead', isBuiltin: false })
    const ws = join(dir, 'lead-ws')
    await teams.upsert({ name: 'Lead 空间队', leadEmployeeId: lead.id, workspacePath: ws })
    const team = (await teams.list())[0]!
    assert.equal(team.members.length, 0, '前置：upsert 不把 Lead 写进成员行')

    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    assert.equal(await resolve(lead.id, 'chat', ''), ws)
  })
})

test('resolve：相对路径与非绝对路径一律忽略（回落默认 cwd）', async () => {
  await withDb(async ({ employees, teams, board }) => {
    const worker = await employees.upsert({ name: '脏路径员工', kind: 'worker', isBuiltin: false })
    // store 层不校验路径（校验在 RPC / 工具契约层）；这里故意写脏值验 resolver 的兜底。
    await teams.upsert({ name: '脏路径队', members: [{ memberType: 'employee', employeeId: worker.id }], workspacePath: 'relative/dir' })
    const resolve = createWorkspaceResolver({ teams, taskBoard: board })
    assert.equal(await resolve(worker.id, 'chat', ''), undefined)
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

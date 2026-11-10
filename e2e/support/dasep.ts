/**
 * 数字员工 E2E 公共夹具（Playwright）
 *
 * 这里只放两类东西：
 *   1. **RPC 调用**：`POST /api/dasep-employee/employee/<method>`，信封
 *      `{type:'client-request', rpcId, method, payload:{args}}` → `{rpcId, result:{ok, value|error}}`。
 *      用例用它做「准备数据 / 服务端口径断言 / 收尾清理」，避免把每个前置都点一遍 UI。
 *   2. **页面操作**：工作区入口、员工行「…」菜单、向导、多选下拉、输入框、确认框。
 *      选择器取自真实源码（`Employees.tsx` / `Sidebar.tsx` / `ChatPanel.tsx` / `TeamCreateForm.tsx` …）。
 *
 * ⚠️ 本文件里的选择器分两档，注释标了「已跑通」的是 2026-11-08 在 dev 环境实测过的；
 *    标「待核」的是按源码推断、尚未跑通的（见各文件头）。
 */
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 数字员工 RPC 命名空间（对应 `/api/dasep-employee/employee/<method>`）。 */
export const EMPLOYEE_NS = 'dasep-employee/employee'

// ── 服务端 wire 类型（只取用例用得到的字段） ─────────────────────────────────────
export interface EmployeeWire {
  id: string
  name: string
  nickname: string | null
  role: string | null
  persona: string | null
  model: string | null
  sandboxMode: string
  longTermMemory: boolean
  status: 'active' | 'disabled'
  skills: string[]
  capabilityAllowlist: string[] | null
  credentialScope?: string | null
  memoryScope?: string | null
  isBuiltin?: boolean
  avatar?: string | null
}

export interface TeamMemberWire {
  memberType: 'employee' | 'human'
  employeeId?: string | null
  userId?: string | null
  name: string
  nickname?: string | null
  isBuiltin?: boolean
}

export interface TeamWire {
  id: string
  name: string
  leadEmployeeId: string | null
  leadName: string | null
  members: TeamMemberWire[]
  workspacePath?: string | null
  quota?: Record<string, number>
}

export interface TaskWire {
  id: string
  teamId: string
  title: string
  description: string | null
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'
  ownerId: string | null
  revision: number
  dispatchState?: string | null
  reviewState?: string | null
  askState?: string | null
  originKind?: string | null
  originKey?: string | null
  createdAt?: number
  cancelledAt?: number | null
  /** SLA 相关（看门狗按 claimed_at / activity_at 判档，`sla_state` 落 'ok'|'stale'|'overdue'） */
  claimedAt?: number | null
  activityAt?: number | null
  stateChangedAt?: number | null
  slaState?: string | null
  reclaimCount?: number
  deadLetter?: boolean
}

export interface ChatMessageWire {
  id: string
  teamId?: string
  senderId?: string
  senderName?: string
  senderKind?: string
  content: string
  createdAt?: number
}

export interface ChatOpenWire {
  employeeId: string
  sessionId: string
  chatKind: string
  existing: boolean
}

export interface RoutineWire {
  id: string
  employeeId: string
  name: string
  prompt: string
  triggerType: 'schedule' | 'event'
  frequency: { kind?: string; hour?: number; minute?: number } | null
  enabled: boolean
  teamId?: string | null
  eventKind?: string | null
}

// ── RPC ────────────────────────────────────────────────────────────────────────
export async function rpc<T>(
  request: APIRequestContext,
  method: string,
  args: unknown = {},
): Promise<T> {
  const endpoint = `${EMPLOYEE_NS}/${method}`
  const rpcId = randomUUID()
  const res = await request.post(`/api/${endpoint}`, {
    data: { type: 'client-request', rpcId, method: endpoint, payload: { args } },
  })
  expect(res.status(), `RPC ${endpoint} 返回 HTTP ${res.status()}`).toBe(200)
  const body = (await res.json()) as {
    rpcId?: string
    result?: { ok: boolean; value?: T; error?: { message: string } }
  }
  expect(body.rpcId, `RPC ${endpoint} rpcId 不匹配`).toBe(rpcId)
  expect(body.result?.ok, `RPC ${endpoint} 业务失败：${body.result?.error?.message ?? '未知错误'}`).toBe(true)
  return body.result?.value as T
}

/**
 * 期望 RPC **业务失败**（用于「服务端硬拒」类断言）。
 * 返回错误文案，调用方自己断言关键字；HTTP 层仍必须是 200（DSH 把业务错误放在 result.error）。
 */
export async function rpcExpectFail(
  request: APIRequestContext,
  method: string,
  args: unknown = {},
): Promise<string> {
  const endpoint = `${EMPLOYEE_NS}/${method}`
  const rpcId = randomUUID()
  const res = await request.post(`/api/${endpoint}`, {
    data: { type: 'client-request', rpcId, method: endpoint, payload: { args } },
  })
  expect(res.status(), `RPC ${endpoint} 返回 HTTP ${res.status()}`).toBe(200)
  const body = (await res.json()) as { result?: { ok: boolean; error?: { message?: string } } }
  expect(body.result?.ok, `RPC ${endpoint} 本应被拒，却成功了`).toBe(false)
  return body.result?.error?.message ?? ''
}

// ── 常用服务端操作（都走上面的 rpc） ──────────────────────────────────────────────
export const api = {
  listEmployees: (request: APIRequestContext) => rpc<EmployeeWire[]>(request, 'list', {}),
  getEmployee: (request: APIRequestContext, id: string) => rpc<EmployeeWire>(request, 'get', { id }),
  upsertEmployee: (request: APIRequestContext, input: Record<string, unknown>) =>
    rpc<EmployeeWire>(request, 'upsert', input),
  removeEmployee: (request: APIRequestContext, id: string) =>
    rpc<{ removed: boolean }>(request, 'remove', { id }),
  setStatus: (request: APIRequestContext, id: string, status: 'active' | 'disabled') =>
    rpc<EmployeeWire>(request, 'setStatus', { id, status }),

  chatOpen: (request: APIRequestContext, employeeId: string) =>
    rpc<ChatOpenWire>(request, 'chatOpen', { employeeId }),
  chatSend: (request: APIRequestContext, employeeId: string, message: string) =>
    rpc<{ accepted: boolean; sessionId: string }>(request, 'chatSend', { employeeId, message }),
  sessionList: (request: APIRequestContext, employeeId: string) =>
    rpc<{ sessionId: string }[]>(request, 'sessionList', { employeeId }),

  listTeams: (request: APIRequestContext) => rpc<TeamWire[]>(request, 'teamList', {}),
  getTeam: (request: APIRequestContext, id: string) => rpc<TeamWire>(request, 'teamGet', { id }),
  upsertTeam: (request: APIRequestContext, input: Record<string, unknown>) =>
    rpc<TeamWire>(request, 'teamUpsert', input),
  removeTeam: (request: APIRequestContext, id: string) =>
    rpc<{ removed: boolean }>(request, 'teamRemove', { id }),
  addTeamMember: (request: APIRequestContext, teamId: string, employeeId: string) =>
    rpc<TeamWire>(request, 'teamAddMember', { teamId, member: { memberType: 'employee', employeeId } }),
  removeTeamMember: (request: APIRequestContext, teamId: string, employeeId: string) =>
    rpc<TeamWire>(request, 'teamRemoveMember', { teamId, memberType: 'employee', refId: employeeId }),

  listTasks: (request: APIRequestContext, teamId: string) =>
    rpc<TaskWire[]>(request, 'taskList', { teamId }),
  tasksByIds: (request: APIRequestContext, ids: string[]) =>
    rpc<TaskWire[]>(request, 'taskList', { ids }),
  tasksByOwner: (request: APIRequestContext, ownerId: string) =>
    rpc<TaskWire[]>(request, 'taskList', { ownerId }),
  createTask: (request: APIRequestContext, input: Record<string, unknown>) =>
    rpc<TaskWire>(request, 'taskCreate', input),
  claimTask: (request: APIRequestContext, id: string, expectedRevision: number, employeeId: string) =>
    rpc<TaskWire>(request, 'taskClaim', { id, expectedRevision, employeeId }),
  updateTask: (request: APIRequestContext, id: string, expectedRevision: number, patch: Record<string, unknown>) =>
    rpc<TaskWire>(request, 'taskUpdate', { id, expectedRevision, patch }),
  removeTask: (request: APIRequestContext, id: string) =>
    rpc<{ removed: boolean }>(request, 'taskRemove', { id }),
  /** 叫停（真人侧）：终态置 completed + cancelledAt，并把原因投给负责人任务会话。 */
  cancelTask: (request: APIRequestContext, id: string, expectedRevision: number, reason?: string) =>
    rpc<{ task: TaskWire; notified: boolean; cancelledTurn: boolean }>(request, 'taskCancel', {
      id,
      expectedRevision,
      ...(reason === undefined ? {} : { reason }),
    }),
  /** 换人**唯一**正确入口：`taskUpdate` 的 patch 白名单里没有 ownerId（传了会被静默忽略）。 */
  reassignTask: (request: APIRequestContext, id: string, expectedRevision: number, toEmployeeId: string, by?: string) =>
    rpc<{ fromOwnerId: string | null; toOwnerId: string; notified: boolean; interrupted: boolean }>(
      request,
      'taskReassign',
      { id, expectedRevision, toEmployeeId, ...(by === undefined ? {} : { by }) },
    ),
  pendingSummary: (request: APIRequestContext) =>
    rpc<{ dispatch: number; ask: number; approval: number; review: number; degraded?: boolean }>(
      request,
      'taskPendingSummary',
      {},
    ),
  /** 验收：accept 会结算并解锁后继任务（群播报 + mailbox 投喂都在这一步）。 */
  taskReview: (request: APIRequestContext, id: string, expectedRevision: number, decision: 'accept' | 'reject', note?: string) =>
    rpc<{ task: TaskWire; decision: 'accept' | 'reject'; notified: boolean }>(request, 'taskReview', {
      id,
      expectedRevision,
      decision,
      ...(note === undefined ? {} : { note }),
    }),

  listTeamChat: (request: APIRequestContext, teamId: string) =>
    rpc<ChatMessageWire[]>(request, 'teamChatList', { teamId }),
  sendTeamChat: (request: APIRequestContext, teamId: string, content: string) =>
    rpc<ChatMessageWire>(request, 'teamChatSend', { teamId, content, senderKind: 'human' }),
  deleteTeamChat: (request: APIRequestContext, teamId: string, ids: string[]) =>
    rpc<{ removed: number }>(request, 'teamChatDelete', { teamId, ids }),
  /**
   * 显式重开会话（关旧建新，上下文清零）。
   * `chatKind` 只影响映射维度：`chat` 用空 sessionKey，`team` 用 teamId，`task` 用 taskId。
   * 用于「同群恒一条 team 映射 / UPSERT 不累积」这类语义断言 —— 不需要真实模型轮次。
   */
  sessionRestart: (
    request: APIRequestContext,
    employeeId: string,
    chatKind: 'chat' | 'team' | 'task' | 'test',
    sessionKey = '',
  ) =>
    rpc<{ session: { sessionId: string }; sessionKey: string; previousSessionId: string | null }>(
      request,
      'sessionRestart',
      { employeeId, chatKind, sessionKey },
    ),

  listRoutines: (request: APIRequestContext, employeeId?: string) =>
    rpc<RoutineWire[]>(request, 'routineList', employeeId === undefined ? {} : { employeeId }),
  upsertRoutine: (request: APIRequestContext, input: Record<string, unknown>) =>
    rpc<RoutineWire>(request, 'routineUpsert', input),
  toggleRoutine: (request: APIRequestContext, id: string, enabled: boolean) =>
    rpc<RoutineWire>(request, 'routineToggle', { id, enabled }),
  removeRoutine: (request: APIRequestContext, id: string) =>
    rpc<boolean>(request, 'routineRemove', { id }),

  pendingApprovals: (request: APIRequestContext) =>
    rpc<unknown[]>(request, 'approvalPending', {}),
}

// ── 数据准备 ───────────────────────────────────────────────────────────────────
/** `MMDD-HHmmss`：给员工名/群名加时间戳，避免撞上「删除后不复用」的登记名。 */
export function stamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${stamp()}-${Math.floor(Math.random() * 90 + 10)}`
}

/**
 * 创建一个**一次性**测试员工（名字唯一），返回 wire。
 * 用例自己负责收尾（`disposeEmployee`）；不想收尾的用例请用文档口径的既有员工。
 */
export async function createTestEmployee(
  request: APIRequestContext,
  input: {
    namePrefix?: string
    nicknamePrefix?: string
    role?: string
    persona?: string
    skills?: string[]
    capabilityAllowlist?: string[]
    sandboxMode?: string
    longTermMemory?: boolean
    status?: 'active' | 'disabled'
    model?: string
  } = {},
): Promise<EmployeeWire> {
  const name = uniqueName(input.namePrefix ?? 'E2E员工')
  // 昵称曾用 `name.slice(-6)`（= 时间戳尾巴 + 两位随机），跨天/跨轮次会与历史遗留员工的昵称撞车
  // （实测：上一轮残留的「E2E昵称-157-60」让本轮 upsert 直接业务失败）。加独立随机段，避免脏数据连坐。
  const nickname = `${input.nicknamePrefix ?? 'E2E昵称'}-${name.slice(-6)}-${Math.random().toString(36).slice(2, 5)}`
  return api.upsertEmployee(request, {
    name,
    nickname,
    role: input.role ?? '测试助理',
    persona: input.persona ?? '你是团队里的测试助理，负责回归用例执行与缺陷复现。',
    skills: input.skills ?? [],
    capabilityAllowlist: input.capabilityAllowlist ?? ['read', 'grep', 'glob'],
    sandboxMode: input.sandboxMode ?? 'read-only',
    longTermMemory: input.longTermMemory ?? true,
    status: input.status ?? 'active',
    ...(input.model === undefined ? {} : { model: input.model }),
  })
}

/**
 * 测试专用只读查询：直接读业务库，用于断言「镜像 / FTS / 映射是否真的清零」（这些表没有 RPC 出口）。
 * 只允许 SELECT —— 写操作一律走 RPC 或 `seedTaskState`。
 */
export function queryDb<T = Record<string, unknown>>(sql: string, params: Array<string | number | null> = []): T[] {
  if (!/^\s*(select|pragma\s+table_info|pragma\s+index_list)/i.test(sql)) {
    throw new Error('queryDb 只接受 SELECT / PRAGMA table_info 类只读语句')
  }
  const dbPath = process.env.DASEP_DB_PATH ?? join(homedir(), '.dasep', 'storage', 'dasep.db')
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/**
 * 测试专用造数：**写**业务库（只允许 INSERT / UPDATE / DELETE，且专用于造前置 / 清理自己造的行）。
 *
 * 为什么需要它：有些前置数据只有真实模型轮次才会产生（会话映射、镜像行），
 * 而本套用例「先写完、不要求跑通」且不改业务码 —— 只好自己落一行等价数据来测**下游清理逻辑**。
 * 用前请确认 SQL 只会碰 e2e 自己造出来的行（用独立 employee_id / session_id / 团队 id），
 * 别去 UPDATE 用户既有数据。返回受影响行数。
 */
export function execDb(sql: string, params: Array<string | number | null> = []): number {
  if (!/^\s*(insert|update|delete)/i.test(sql)) {
    throw new Error('execDb 只接受 INSERT / UPDATE / DELETE（SELECT 请用 queryDb）')
  }
  const dbPath = process.env.DASEP_DB_PATH ?? join(homedir(), '.dasep', 'storage', 'dasep.db')
  const db = new DatabaseSync(dbPath)
  try {
    return Number(db.prepare(sql).run(...params).changes ?? 0)
  } finally {
    db.close()
  }
}

/**
 * 测试专用造数：把一条任务直接置成「草案 / 待答复 / 待验收」。
 *
 * 为什么不能走 RPC：`taskCreate` / `taskUpdate` 改不了这三态 —— `requirePatch()` 的白名单只有
 * `title / description / blockedBy / writeScopes`（employee-rpc.ts:255-277），三态在实现里只由
 * 员工轮次的 `task_assign` / `task_ask` / `task_complete` 写入。
 *
 * 做法：直连业务库 `~/.dasep/storage/dasep.db`（Node 22 内置 `node:sqlite`），**只 UPDATE 指定 id 这一行**，
 * 并把 `revision` 加一（乐观锁：前端拿到旧 revision 会刷新，不会拿旧值做 CAS）。
 * 造完记得 `api.removeTask()` 清行；前端要 `page.reload()` 才会重新拉任务列表（tab 只过滤内存）。
 */
export function seedTaskState(
  taskId: string,
  patch: {
    status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'
    dispatchState?: 'proposed' | 'approved'
    reviewState?: 'none' | 'submitted' | 'rejected' | 'accepted'
    askState?: 'none' | 'waiting'
    askQuestion?: string
    askedTo?: 'human' | 'lead'
    ownerId?: string | null
    reviewNote?: string
  },
): void {
  const dbPath = process.env.DASEP_DB_PATH ?? join(homedir(), '.dasep', 'storage', 'dasep.db')
  const db = new DatabaseSync(dbPath)
  try {
    const now = Date.now()
    const sets: string[] = ['revision = revision + 1', 'updated_at = ?', 'activity_at = ?']
    const args: Array<string | number | null> = [now, now]

    if (patch.status !== undefined) {
      sets.push('status = ?')
      args.push(patch.status)
      sets.push('state_changed_at = ?')
      args.push(now)
    }
    if (patch.ownerId !== undefined) {
      sets.push('owner_id = ?')
      args.push(patch.ownerId)
      if (patch.ownerId !== null) {
        sets.push('claimed_at = ?')
        args.push(now)
      }
    }
    if (patch.dispatchState !== undefined) {
      sets.push('dispatch_state = ?')
      args.push(patch.dispatchState)
    }
    if (patch.reviewState !== undefined) {
      sets.push('review_state = ?')
      args.push(patch.reviewState)
      sets.push('submitted_at = ?')
      args.push(patch.reviewState === 'submitted' ? now : null)
    }
    if (patch.reviewNote !== undefined) {
      sets.push('review_note = ?')
      args.push(patch.reviewNote)
    }
    if (patch.askState !== undefined) {
      sets.push('ask_state = ?')
      args.push(patch.askState)
      sets.push('asked_at = ?')
      args.push(patch.askState === 'waiting' ? now : null)
      sets.push('ask_question = ?')
      args.push(patch.askState === 'waiting' ? (patch.askQuestion ?? 'E2E：这一步按哪个口径做？') : null)
      sets.push('asked_to = ?')
      args.push(patch.askState === 'waiting' ? (patch.askedTo ?? 'human') : null)
    }

    const updated = db
      .prepare(`UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ?`)
      .run(...args, taskId)
    if (Number(updated.changes) !== 1) {
      throw new Error(`seedTaskState 没命中任务 ${taskId}（changes=${String(updated.changes)}）`)
    }
  } finally {
    db.close()
  }
}

/**
 * 测试专用造数：把任务的「时间轴」往前拨，用来命中 SLA 各档位（不改配置、不改业务代码）。
 *
 * 判定见 `dasep-common/supervisor/watchdog-core.ts:83`，默认阈值（employee-settings.ts:468）：
 *   stale    ：activity 停 > 10min（产出）且 > 15min（进展）
 *   overdue  ：activity 停 > 45min（升级），或 claimed_at 早于 480min（硬线）
 * 巡检每 60s 跑一次（`index.ts#apply`），所以拨完要等 ≤60s 才落 `sla_state`。
 */
export function ageTask(
  taskId: string,
  opts: { claimedAgoMinutes?: number; activityAgoMinutes?: number; stateAgoMinutes?: number },
): void {
  const dbPath = process.env.DASEP_DB_PATH ?? join(homedir(), '.dasep', 'storage', 'dasep.db')
  const db = new DatabaseSync(dbPath)
  try {
    const now = Date.now()
    const sets: string[] = ['revision = revision + 1', 'updated_at = ?']
    const args: Array<string | number | null> = [now]
    if (opts.claimedAgoMinutes !== undefined) {
      sets.push('claimed_at = ?')
      args.push(now - opts.claimedAgoMinutes * 60_000)
    }
    if (opts.activityAgoMinutes !== undefined) {
      sets.push('activity_at = ?')
      args.push(now - opts.activityAgoMinutes * 60_000)
    }
    if (opts.stateAgoMinutes !== undefined) {
      sets.push('state_changed_at = ?')
      args.push(now - opts.stateAgoMinutes * 60_000)
    }
    const updated = db.prepare(`UPDATE dasep_task SET ${sets.join(', ')} WHERE id = ?`).run(...args, taskId)
    if (Number(updated.changes) !== 1) throw new Error(`ageTask 没命中任务 ${taskId}`)
  } finally {
    db.close()
  }
}

/**
 * 收尾：先停用再删除（后端硬规则：在职员工不可删）。
 * `remove` 失败不抛断言，返回 false —— 收尾失败不该把用例判负。
 */
export async function disposeEmployee(request: APIRequestContext, id: string): Promise<boolean> {
  try {
    await api.setStatus(request, id, 'disabled')
    await api.removeEmployee(request, id)
    return true
  } catch {
    return false
  }
}

/** 一次性测试群：`group-<stamp>`，成员 = 给定员工 + 内置管家（服务端兜底）。 */
export async function createTestTeam(
  request: APIRequestContext,
  employeeIds: string[] = [],
  namePrefix = 'E2E群',
): Promise<TeamWire> {
  return api.upsertTeam(request, {
    name: uniqueName(namePrefix),
    // 成员必须写成 `{memberType:'employee', employeeId}`：服务端 `assertMemberRefs()`
    // 按 memberType 分支，字符串会被当成「真人」并要求 userId（见 employee-store.ts:532-541）。
    members: employeeIds.map((id) => ({ memberType: 'employee' as const, employeeId: id })),
  })
}

/** 展示名口径：`昵称（名字）`；没昵称只显名字（与 `shared.ts#employeeDisplayName` 同口径）。 */
export function displayName(emp: Pick<EmployeeWire, 'name' | 'nickname'>): string {
  const nick = emp.nickname ?? ''
  if (nick === '' || nick === emp.name) return emp.name
  return `${nick}（${emp.name}）`
}

/** 找一个现成的 active 员工（优先非内置）；没有就建一个。 */
export async function getOrCreateActiveEmployee(
  request: APIRequestContext,
): Promise<EmployeeWire> {
  const employees = await api.listEmployees(request)
  const reusable = employees.find((e) => e.status === 'active' && e.isBuiltin !== true)
  return reusable ?? createTestEmployee(request)
}

// ── 页面：入口与左栏 ──────────────────────────────────────────────────────────────
/** 进入「数字员工」工作区（已跑通）。 */
export async function openEmployeeWorkspace(page: Page): Promise<void> {
  await page.goto('/')
  // 定位**左栏 nav** 里的「数字员工」：`getByText(...).first()` 会先命中首页卡片里的同名标题，
  // 点进去不是员工工作区（reload 后尤为明显），「更多功能」按钮就不会出现。
  const nav = page.locator('nav').getByText('数字员工', { exact: true }).first()
  await expect(nav, '左栏导航未出现「数字员工」：确认 dev:all 已启动且页面加载完成').toBeVisible()
  await nav.click()
  await expect(page.getByRole('button', { name: '更多功能' })).toBeVisible()
}

/** 左栏「真人档案」九宫格入口 → 添加员工 → 右侧独立页「新建数字员工」（已跑通）。 */
export async function openNewEmployeeWizard(page: Page): Promise<void> {
  await page.getByRole('button', { name: '更多功能' }).click()
  await page.getByRole('menuitem', { name: '添加员工' }).click()
  await expect(page.locator('aside[aria-label="新建数字员工"]')).toBeVisible()
}

/**
 * 当前打开的员工表单（新建 / 编辑共用一个 aside，已跑通）。
 * 编辑态的 aria-label 是「编辑数字员工」（EmployeeWizard.tsx 按 editEmp 是否为 null 切换），
 * 只认新建态会在编辑场景里永远等不到节点。
 */
export const wizardOf = (page: Page) =>
  page.locator('aside[aria-label="新建数字员工"], aside[aria-label="编辑数字员工"]')

/** 员工行（role=button，含展示名与角色描述）。 */
export function employeeRow(page: Page, display: string): Locator {
  return page.getByRole('button').filter({ hasText: display }).first()
}

export function teamRow(page: Page, teamName: string): Locator {
  return page.getByRole('button').filter({ hasText: teamName }).first()
}

/**
 * 打开员工单聊：点左栏行。
 * 行 hover 才会显示「…」，点行本身是打开会话。
 */
export async function openEmployeeChat(page: Page, emp: Pick<EmployeeWire, 'name' | 'nickname'>): Promise<void> {
  const row = employeeRow(page, displayName(emp))
  await expect(row, `左栏找不到员工「${displayName(emp)}」`).toBeVisible()
  await row.click()
  await expect(page.locator('[class*="chatHead"]').first()).toContainText(displayName(emp))
}

/**
 * 打开左栏行的「…」弹层。
 * 员工菜单挂在 body（`data-emp-menu`），群聊菜单是 `data-team-menu`。
 */
export async function openRowMenu(
  page: Page,
  kind: 'employee' | 'team',
  row: Locator,
): Promise<Locator> {
  await row.hover()
  await row.getByRole('button', { name: '更多操作' }).click()
  const menu = page.locator(kind === 'employee' ? '[data-emp-menu]' : '[data-team-menu]')
  await expect(menu).toBeVisible()
  return menu
}

/** 在已打开的弹层里点某个动作按钮（按可见文案，已跑通于员工「设置」）。 */
export async function clickMenuAction(menu: Locator, label: string | RegExp): Promise<void> {
  await menu.getByRole('button', { name: label }).click()
}

// ── 页面：向导 / 多选下拉 ─────────────────────────────────────────────────────────
/**
 * 按字段标题定位 `pubField` 容器 → 取其中的多选下拉触发器（第一个 button）。
 * 未选中时按钮里是占位文案，选中后被 chips 替换，所以不能按触发器文字定位。
 */
export function dropdownTrigger(wizard: Locator, labelStartsWith: string): Locator {
  return wizard
    .locator('[class*="pubField"]')
    .filter({ hasText: labelStartsWith })
    .first()
    .locator('button')
    .first()
}

export interface BasicInfoInput {
  name: string
  nickname: string
  role?: string
  persona?: string
}

/** 名称 / 昵称 / 角色描述 / Persona：四字段常显（已跑通）。 */
export async function fillBasicInfo(wizard: Locator, input: BasicInfoInput): Promise<void> {
  await wizard.getByLabel(/名称（必填/).fill(input.name)
  await wizard.getByLabel(/昵称（可空/).fill(input.nickname)
  await wizard.getByLabel(/角色描述/).fill(input.role ?? '测试助理')
  await wizard.getByLabel(/Persona/).fill(
    input.persona ?? '你是团队里的测试助理，负责回归用例执行与缺陷复现。',
  )
}

/**
 * 多选下拉：点触发器 → 按行文本点选 → Esc 收起（已跑通）。
 * 收起必须用 Esc：`useAnchoredPopup` 在 mousedown 捕获阶段先关，触发器的 onClick 又翻回 true。
 */
export async function pickInDropdown(
  page: Page,
  trigger: Locator,
  optionTexts: readonly string[],
): Promise<void> {
  await trigger.click()
  // 候选行必须限定在弹出面板内：面板里也有 `div[role="button"]`，而左栏员工/群聊行同样是
  // `div[role="button"]`。若按整个页面取 `.first()`，选项文本恰好等于某个左栏行名字时
  // 会误点左栏（页面被切走、创建面板消失，表现为「保存按钮找不到」）。面板结构固定：
  // input[搜索选项] → .search → .panel，用 xpath 上溯两级最稳。
  const popup = page.getByLabel('搜索选项').locator('xpath=../..')
  await expect(popup).toBeVisible()
  for (const text of optionTexts) {
    const row = popup.locator('div[role="button"]').filter({ hasText: text }).first()
    await expect(row, `下拉里找不到选项「${text}」`).toBeVisible()
    await row.click()
    await expect(trigger).toContainText(text)
  }
  await page.keyboard.press('Escape')
  await expect(page.locator('input[aria-label="搜索选项"]')).toHaveCount(0)
}

/** 展开「更多配置」折叠区（Skill / 能力 / 运行参数都在里面）。 */
export async function expandAdvanced(wizard: Locator): Promise<void> {
  const toggle = wizard.getByRole('button', { name: /更多配置/ })
  if (!(await toggle.getAttribute('aria-expanded'))?.includes('true')) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

// ── 页面：聊天输入 / 确认框 ───────────────────────────────────────────────────────
/**
 * 单聊输入框（ChatComposer）。
 *
 * 2026-11-09：内置管家窗口的 placeholder 额外加了「我可以帮你创建员工与团队」前缀，
 * 普通员工 / 任务会话仍是原来的「给员工派活儿…」。两版都含「给员工派活儿」，
 * 这里用正则一次兼容，别再把某一种窗口的选择器写死（TC-TB-02 要开管家窗口）。
 */
export function chatComposer(page: Page): Locator {
  return page.getByPlaceholder(/给员工派活儿/)
}

/** 群聊输入框。 */
export function teamComposer(page: Page): Locator {
  return page.getByPlaceholder('输入消息…（可点右侧回形针添加附件）')
}

/** 发送一条聊天消息（Enter 提交，与真人操作一致）。 */
export async function sendChat(page: Page, text: string): Promise<void> {
  await chatComposer(page).fill(text)
  await chatComposer(page).press('Enter')
}

/** 共享 ConfirmDialog：`role=dialog` + aria-label=标题，按钮是 取消 / confirmText。 */
export async function confirmDialog(page: Page, title: string | RegExp, confirmText = '删除'): Promise<void> {
  const dialog = page.getByRole('dialog', { name: title })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: confirmText }).click()
}

/** 顶部 toast 文案（组件把消息渲染在页面顶部，等它出现并返回文本）。 */
export async function expectToast(page: Page, pattern: RegExp | string): Promise<void> {
  const toast = page.locator('[class*="toast"]').filter({ hasText: pattern }).first()
  await expect(toast).toBeVisible({ timeout: 15_000 })
}

/** 当前是否允许跑「依赖真实模型」的用例（默认不允许，避免无模型环境误红）。 */
export const WITH_MODEL = process.env.E2E_WITH_MODEL === '1'

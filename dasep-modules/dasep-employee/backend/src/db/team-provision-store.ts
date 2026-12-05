/**
 * 「一句话建团队」的单事务落库编排。
 *
 * 为什么不循环调 `employee/upsert` + `teamUpsert`：那两个 handler 各自开事务，
 * 中途失败会留下「建了 3 个员工但没建群」的半成品。这里在**一个 db.transaction**
 * 里写完员工三张表 + 团队 + 成员行，全成或全回滚。
 *
 * 与 `employee-store.ts` / `team-store.ts` 的 upsert 同口径（列名、默认值、幂等策略），
 * 但不复用它们的 `upsert()`（内部自带事务，嵌套会炸）。字段口径变更时要同步这两处。
 *
 * 服务端固定补齐：内置管家进群并担任 Lead、工作空间默认路径、模型留空跟随全局默认、
 * 长期记忆默认开、技能按当前库已安装且启用过滤。
 */
import { randomUUID } from 'node:crypto'
import { getDefaultLogger, logCatch, type IAppDb } from '@dasep-ai/common'
import {
  businessExcerpt,
  errorContext,
  type TeamDraft,
  type TeamDraftEmployee,
  type TeamProvisionEmployeeResult,
  type TeamProvisionResult,
} from '../domain/team-provision/contract.ts'
import { normalizeTeamPrompt } from '../domain/team-prompt.ts'
import { withDefaultEmployeeCapabilities, stripSkillOwnedTools } from '../domain/capabilities.ts'
import { assignEmployeeAvatars } from '../domain/employee-avatar.ts'
import { defaultTeamWorkspace, ensureDir } from '../workspace-defaults.ts'
// 2026-12-04：一句话建团队也要铺同一套全行业通用骨架。
import { scaffoldTeamWorkspace } from '../workspace-layout.ts'

const log = () => getDefaultLogger('dasep-employee.team-provision')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/team-provision-store.ts', fn: 'provisionTeam' }
/** 空技能工具集（未注入 resolver 时的缺省：不剔除）。 */
const EMPTY_TOOLS: ReadonlySet<string> = new Set<string>()

/** 当前库里已安装且启用的技能名；表不存在 / 查询失败按空集处理（技能全被过滤，不阻断建团队）。 */
async function installedSkillNames(db: IAppDb): Promise<Set<string>> {
  try {
    const rows = await db.query<{ name: string }>('SELECT name FROM dasep_skill WHERE enabled = 1')
    return new Set(rows.map((r) => r.name))
  } catch (err) {
    // 表不存在 / 查询失败：技能全被过滤，但团队照建。必须留痕，否则「技能配了却没绑」无从查起。
    log().warn('团队创建读取已启用技能失败（本次技能全部过滤）', {
      where: `${WHERE.file}#installedSkillNames`,
      ...errorContext(err),
    })
    return new Set()
  }
}

/** 名称占用全集：永久占用表 + 在职员工 name/nickname + 团队名。员工名与团队名共用寻址命名空间。 */
async function takenNames(db: IAppDb): Promise<Set<string>> {
  const set = new Set<string>()
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim() !== '') set.add(v.trim().toLowerCase())
  }
  try {
    const claims = await db.query<{ name: string }>('SELECT name FROM dasep_roster_name')
    for (const r of claims) add(r.name)
    const employees = await db.query<{ name: string; nickname: string | null }>('SELECT name, nickname FROM dasep_employee')
    for (const r of employees) {
      add(r.name)
      add(r.nickname)
    }
    const teams = await db.query<{ name: string }>('SELECT name FROM dasep_team')
    for (const r of teams) add(r.name)
  } catch (err) {
    logCatch(log(), WHERE, err, { step: 'takenNames' })
  }
  return set
}

/** 团队名冲突自动加后缀（团队名要唯一：workspace 路径按它生成，重名会撞目录）。 */
function uniqueName(base: string, taken: Set<string>): string {
  const head = base.slice(0, 24)
  let name = head
  let n = 2
  while (taken.has(name.toLowerCase()) && n < 100) {
    const suffix = ` ${n}`
    name = `${head.slice(0, Math.max(1, 24 - suffix.length))}${suffix}`
    n += 1
  }
  taken.add(name.toLowerCase())
  return name
}

/**
 * 员工名允许重名（2026-12-02 用户口径）：只 trim + 截 24 字，绝不加「 2」后缀。
 *
 * 加后缀会直接炸派活链路：Lead/模型按草案名「前端开发工程师」去 task_assign，
 * 而库里是「前端开发工程师 2」，名字对不上 → created:0 failed:2 → 模型误判
 * 「花册里没有前端工程师」并发出矛盾播报。员工寻址走 employeeId（UUID），
 * 重名不会错派；@ 裸称呼撞多个名字时由 parseMentions 多目标拦截兜底。
 */
function employeeDisplayName(raw: string): string {
  return raw.trim().slice(0, 24)
}

export interface ProvisionTeamDeps {
  db: IAppDb
}

/** 建员工前的准备结果（纯数据，写库由调用方在自己的事务里做）。 */
interface PreparedEmployeeRow {
  key: string
  id: string
  name: string
  role: string
  persona: string
  sandboxMode: string
  tags: string
  avatar: string | null
  skills: string[]
  capabilities: string[]
}

/**
 * 准备一批员工行：名字去重、头像分配、技能/能力归一。
 *
 * 抽出来的原因：建团队和「往现有团队加人」必须走同一套默认口径
 * （技能过滤、默认能力、名字占用表、头像分配），否则两边迟早漂移。
 */
async function prepareEmployeeRows(
  db: IAppDb,
  employees: readonly TeamDraftEmployee[],
  seed: string,
  skillOwnedTools?: () => ReadonlySet<string>,
): Promise<{ rows: PreparedEmployeeRow[]; installedSkills: number; filteredSkills: number }> {
  const skills = await installedSkillNames(db)
  // 员工名不再查占用表（允许重名，见 employeeDisplayName）；团队名仍查，故 takenNames 保留在 provisionTeam。
  const usedAvatars = await db.query<{ avatar: string | null }>(
    'SELECT avatar FROM dasep_employee WHERE avatar IS NOT NULL',
  )
  const avatars = assignEmployeeAvatars(employees.length, {
    seed,
    taken: usedAvatars.map((r) => r.avatar),
  })
  const rows = employees.map((e, i): PreparedEmployeeRow => ({
    key: e.key,
    id: randomUUID(),
    name: employeeDisplayName(e.name),
    role: e.role,
    persona: e.persona,
    sandboxMode: e.sandboxMode,
    tags: JSON.stringify(e.tags),
    avatar: avatars[i] ?? null,
    skills: e.skills.filter((s) => skills.has(s)),
    capabilities: stripSkillOwnedTools(
      withDefaultEmployeeCapabilities(e.capabilities),
      skillOwnedTools === undefined ? EMPTY_TOOLS : skillOwnedTools(),
    ),
  }))
  const filteredSkills = rows.reduce(
    (n, row, i) => n + (employees[i]!.skills.length - row.skills.length), 0,
  )
  return { rows, installedSkills: skills.size, filteredSkills }
}

/** 在调用方事务内插入已准备的员工行；teamId 非空时同时写入团队成员行。 */
async function insertPreparedEmployees(db: IAppDb, rows: readonly PreparedEmployeeRow[], teamId?: string): Promise<void> {
  for (const row of rows) {
    await db.exec(
      `INSERT INTO dasep_employee
         (id, name, nickname, role, persona, model, credential_scope, sandbox_mode, memory_scope,
          context_mode, long_term_memory, status, market_template_id, kind, is_builtin, capability_tags, avatar)
       VALUES (?, ?, NULL, ?, ?, '', NULL, ?, NULL, 'fresh', 1, 'active', NULL, 'worker', 0, ?, ?)`,
      [row.id, row.name, row.role, row.persona, row.sandboxMode, row.tags, row.avatar],
    )
    for (const skill of row.skills) {
      await db.exec('INSERT INTO dasep_employee_skill (employee_id, skill_id) VALUES (?, ?)', [row.id, skill])
    }
    for (const cap of row.capabilities) {
      await db.exec('INSERT INTO dasep_employee_capability (employee_id, tool_name) VALUES (?, ?)', [row.id, cap])
    }
    if (teamId !== undefined && teamId !== '') {
      await db.exec(
        "INSERT INTO dasep_team_member (team_id, member_type, employee_id, user_id, team_role) VALUES (?, 'employee', ?, NULL, NULL)",
        [teamId, row.id],
      )
    }
  }
}

/**
 * 往现有团队创建员工（2026-12-01）：不新建团队、不动 Lead，单事务里建员工 + 入群。
 *
 * 与 `provisionTeam` 共用 prepare/insert 两步，保证「新建员工」和「建团队时顺带建员工」
 * 的默认能力、技能过滤、名字占用、头像分配完全一致。
 */
export async function provisionEmployeesIntoTeam(
  db: IAppDb,
  employees: readonly TeamDraftEmployee[],
  teamId: string,
  skillOwnedTools?: () => ReadonlySet<string>,
): Promise<TeamProvisionEmployeeResult[]> {
  const where = `${WHERE.file}#provisionEmployeesIntoTeam`
  if (employees.length === 0) return []
  log().info('创建员工并加入团队开始', { where, teamId, employees: employees.length })
  const prepared = await prepareEmployeeRows(db, employees, teamId, skillOwnedTools)
  try {
    await db.transaction(async () => {
      await insertPreparedEmployees(db, prepared.rows, teamId)
    })
  } catch (err) {
    log().error('创建员工并加入团队失败（已整体回滚）', {
      where, teamId, employees: employees.length, ...errorContext(err),
    })
    throw err
  }
  log().info('创建员工并加入团队已落地', {
    where, teamId, employees: prepared.rows.length,
    installedSkills: prepared.installedSkills, filteredSkills: prepared.filteredSkills,
  })
  return prepared.rows.map((r) => ({
    key: r.key, id: r.id, name: r.name, skills: r.skills, capabilities: r.capabilities,
  }))
}

/** 建团队 + 建员工 + 绑定技能/能力 + 拉进群，单个事务。 */
export async function provisionTeam(
  db: IAppDb,
  draft: TeamDraft,
  /**
   * 技能工具并集（2026-11-26 用户口径）：技能声明的工具**不写进能力白名单**，
   * 装配时按员工已选技能动态并入即可。缺省（未装配壳侧技能包）→ 不剔除，历史行为。
   */
  skillOwnedTools?: () => ReadonlySet<string>,
): Promise<TeamProvisionResult> {
  const started = Date.now()
  const where = `${WHERE.file}#provisionTeam`
  /** 事务前后、成功失败都带这份现场，配合 errorContext 的 stack 可直接定位。 */
  const context = {
    teamName: draft.teamName,
    employees: draft.employees.length,
    business: businessExcerpt(draft.business),
    // 群设定字数：建团队日志里能直接看出「这次有没有带群设定、带了多长」。
    teamPromptChars: typeof draft.teamPrompt === 'string' ? draft.teamPrompt.trim().length : 0,
  }
  log().info('团队创建事务开始', { where, ...context })
  const taken = await takenNames(db)
  const leadRows = await db.query<{ id: string }>(
    "SELECT id FROM dasep_employee WHERE is_builtin = 1 AND kind = 'lead' LIMIT 1",
  )
  const leadId = leadRows[0]?.id
  if (leadId === undefined || leadId === '') {
    log().error('团队创建中止：系统内置管家尚未装配', {
      where,
      ...context, takenNames: taken.size,
    })
    throw new Error('系统内置管家尚未装配，无法创建团队（请重启后再试）')
  }

  const teamId = randomUUID()
  const teamName = uniqueName(draft.teamName, taken)
  const memberCount = draft.employees.length + 1
  const quota: Record<string, number> = { ...(draft.quota ?? {}) }
  // 别让草案自己把自己卡住：成员数含内置管家，两个上限都要兜住。
  if (quota.maxMembers !== undefined && quota.maxMembers < memberCount) quota.maxMembers = memberCount
  if (quota.maxEmployees !== undefined && quota.maxEmployees < memberCount) quota.maxEmployees = memberCount
  const workspacePath = defaultTeamWorkspace(teamName)
  // 群级提示词（2026-11-25）：草案里带出来的「本群设定」。空 = 不注入（团队照建，不因为缺这段卡住）。
  // 归一规则与 DAO 同源（domain/team-prompt.ts）：trim、空白即 null。
  // 版本号：有内容即 1（首次落库算第一版），与 employee-store upsert 的「真变更才 +1」口径一致。
  const teamPrompt = normalizeTeamPrompt(draft.teamPrompt)
  const teamPromptVersion = teamPrompt === null ? 0 : 1

  // 与「往现有团队加人」共用同一套准备逻辑（名字占用 / 头像 / 技能过滤 / 默认能力）。
  const prepared = await prepareEmployeeRows(db, draft.employees, teamName, skillOwnedTools)
  const created: TeamProvisionEmployeeResult[] = prepared.rows.map((r) => ({
    key: r.key, id: r.id, name: r.name, skills: r.skills, capabilities: r.capabilities,
  }))
  const filteredSkills = prepared.filteredSkills
  try {
    await db.transaction(async () => {
      await insertPreparedEmployees(db, prepared.rows)
      await db.exec(
        `INSERT INTO dasep_team
           (id, name, lead_employee_id, routing_policy, meeting_policy, quota, sandbox_mode,
            credential_scope, workspace_path, avatar, team_prompt, team_prompt_version)
         VALUES (?, ?, ?, '{}', '{}', ?, NULL, NULL, ?, NULL, ?, ?)`,
        [teamId, teamName, leadId, JSON.stringify(quota), workspacePath, teamPrompt, teamPromptVersion],
      )
      for (const row of created) {
        await db.exec(
          "INSERT INTO dasep_team_member (team_id, member_type, employee_id, user_id, team_role) VALUES (?, 'employee', ?, NULL, NULL)",
          [teamId, row.id],
        )
      }
      // 内置管家始终进群（今天这段逻辑只在前端 TeamCreateForm 里有，后端必须补）。
      await db.exec(
        "INSERT INTO dasep_team_member (team_id, member_type, employee_id, user_id, team_role) VALUES (?, 'employee', ?, NULL, NULL)",
        [teamId, leadId],
      )
    })
  } catch (err) {
    // 单事务的价值就在「全成或全回滚」；失败必须留一条带 stack 的现场，否则只看到 RPC 报错。
    log().error('团队创建事务失败（已整体回滚）', {
      where,
      ...context, teamId, teamName, leadId,
      installedSkills: prepared.installedSkills, filteredSkills,
      elapsedMs: Date.now() - started,
      ...errorContext(err),
    })
    throw err
  }

  // 工作空间目录是文件系统副作用，放事务外；失败不回滚数据（首次群聊还会再建一次）。
  // 2026-12-04：根建好后立刻铺通用骨架 + WORKSPACE.md；与 employee-rpc#teamUpsert 同一套。
  try {
    ensureDir(workspacePath)
    scaffoldTeamWorkspace(workspacePath)
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'provisionTeam.ensureDir' }, err, {
      step: 'ensureDir', teamId, workspacePath, ...context,
    })
  }

  log().info('一句话建团队已落地', {
    where,
    teamId, teamName, leadId, employees: created.length, memberCount,
    installedSkills: prepared.installedSkills, filteredSkills,
    elapsedMs: Date.now() - started,
  })
  return { teamId, teamName, leadEmployeeId: leadId, employees: created, memberCount }
}

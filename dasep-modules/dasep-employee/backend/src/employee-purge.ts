/**
 * 数字员工「删除级联清理」—— 员工 / 群 / 任务的落盘数据统一收尾（2026-11-14）。
 *
 * ## 为什么需要这个文件
 * 删除动作原本只清**业务库行**（dasep.db）+ 状态目录（SELF.md / TEAM.md），但一个员工/群/任务
 * 真正占空间、且用户能看见的残留全在别处：
 *
 * | 落点 | 内容 | 之前是否清 |
 * |---|---|---|
 * | `~/.dasep/workspaces/employee-<id>/` | 该员工单聊的全部产物 | ❌ |
 * | `~/.dasep/workspaces/team-*-<id>/{shared,tasks/*}/` | 群共享区 + 每个任务的工作目录 | ❌ |
 * | `~/.dasep/dsh/sessions/<cwd-key>/session-<uuid>/session.vN.jsonl.zstd` | 聊天正文（单聊/群聊/任务会话） | ❌（只有「删群聊消息」前端会顺带删） |
 * | `u_session_projcache_sessions`（DSH sqlite） | 会话投影缓存（标题/token 用量…） | ❌ |
 * | `dasep_session_meta` / `dasep_message_meta` / 长会话镜像 | DASEP 元数据 | ❌ |
 * | `dasep_lead_intent` / `dasep_employee_inbox_queue` / `dasep_im_binding` / `dasep_im_last_target` / `dasep_personal_task` | 无 FK 的悬浮表（指向已删实体） | ❌ |
 *
 * 用户口径（2026-11-14）：**删员工/删群/删任务 = 把落盘的数据全部删掉**，包括每个群对应的
 * 工作空间（群里所有对话、员工在该群的记忆、聊天记录）。
 *
 * ## 分层
 * - **本文件（模块 backend）**：业务库行 + 模块自己的目录（workspaces / employee state）。
 * - **宿主桥 `dasepSessionPurge`**（`dasep-desktop/host/dasep-session-delete.ts` provide）：
 *   DSH 侧归档停活 + 删 jsonl + 清投影缓存 + 清 meta + 落删除墓碑。模块 backend 进不去
 *   DSH 的 workspaceRegistry / sessionProjectionCache，只能经它转达。
 *
 * ## 顺序
 * `snapshotX()`（删库**之前**取会话 id 与目录）→ 业务删除（FK 级联）→ `purgeX()`（删会话 +
 * 删目录 + 清悬浮表）。先库后文件：库删失败时用户还能重试，文件删失败只留孤儿（有报告可查）。
 *
 * ## 边界（不删什么）
 * - **手动改过路径的团队**（`workspace_path` 不在 `~/.dasep/workspaces/` 下）：只清该团队名下的
 *   会话，**不删目录**——用户可能把它指向了一个真实项目盘（删了不可恢复）。这类目录在报告里
 *   记成 `dirsSkipped`，日志 warn。
 * - 审计流水（`dasep_audit`）：保留。它记的是「谁在什么时候删了什么」，删完就没有取证依据了。
 * - 员工个人 SELF.md 仍由 `removeEmployeeStateDir` 清（既有口径，本文件不重复实现）。
 */
import { existsSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { getDefaultLogger, type IAppDb } from '@dasep-ai/common'
import type { DasepSessionPurgePort } from '@dasep-ai/core'
import { deleteFtsBySessionIds } from './db/longconv-fts.ts'
import type { PurgePreview, PurgePreviewGroup } from './domain/types.ts'
import { collectTaskSubtree } from './domain/task-subtree.ts'
import {
  employeeSelfPath,
  listEmployeeTeamMemories,
  removeEmployeeTeamMemories,
  teamMemberStatePath,
  teamStatePath,
} from './employee-state-store.ts'
import { defaultEmployeeWorkspace, defaultTeamWorkspace, taskDirUnder, teamSharedDir, workspacesRoot } from './workspace-defaults.ts'

const log = () => getDefaultLogger('dasep-employee.purge')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-purge.ts' }

/** 删除前的快照：会话 id 与目录必须在删库前取（删库后映射行就没了）。 */
export interface EmployeePurgeSnapshot {
  readonly employeeId: string
  readonly sessionIds: readonly string[]
  readonly dirs: readonly string[]
}

export interface TeamPurgeSnapshot {
  readonly teamId: string
  readonly sessionIds: readonly string[]
  readonly taskIds: readonly string[]
  readonly dirs: readonly string[]
}

export interface TaskPurgeSnapshot {
  readonly taskId: string
  readonly sessionIds: readonly string[]
  readonly dirs: readonly string[]
}

/** 清理报告（进审计 detailJson / 日志，便于事后核对「到底删了什么」）。 */
export interface PurgeReport {
  /** 送去宿主桥的会话 id 数。 */
  readonly sessionsRequested: number
  /** 宿主桥确认已删的会话数。 */
  readonly sessionsDeleted: number
  /** 删除失败的会话（文件被占用等；不阻断业务删除）。 */
  readonly sessionFailures: readonly { readonly sessionId: string; readonly error: string }[]
  /** 摘掉的 DSH workspace 登记数。 */
  readonly workspacesRemoved: number
  /** 实际删掉的目录。 */
  readonly dirsRemoved: readonly string[]
  /** 有意跳过的目录（手配到工作空间根之外的团队目录）。 */
  readonly dirsSkipped: readonly { readonly dir: string; readonly reason: string }[]
  /** 删掉的零散文件（如该员工在各群里的成员记忆 `teams/<teamId>/<employeeId>.md`）。 */
  readonly filesRemoved: readonly string[]
  /** 各悬浮表删掉的行数（表名 → 行数，0 也记，便于看有没有漏）。 */
  readonly rowsDeleted: Readonly<Record<string, number>>
  /** 非致命告警（宿主桥缺失、单表清理失败等）。 */
  readonly warnings: readonly string[]
}

/**
 * 目录是否允许递归删除：必须是 `workspacesRoot()` 之下、且不是根本身。
 *
 * 这条闸是「手配 workspace_path」的唯一防呆：用户可以把团队空间指到 `D:\项目\真代码`，
 * 删团队时绝不能把那个目录端了。工作空间根之下的（`team-*` / `employee-*`）都是我们建的，
 * 里外都是会话产物，删就是了。
 */
function assertRemovableDir(dir: string): { ok: true } | { ok: false; reason: string } {
  const trimmed = dir.trim()
  if (trimmed === '') return { ok: false, reason: '空路径' }
  if (!isAbsolute(trimmed)) return { ok: false, reason: '非绝对路径' }
  const root = resolve(workspacesRoot())
  const target = resolve(trimmed)
  const rel = relative(root, target)
  if (rel === '') return { ok: false, reason: '等于工作空间根，拒绝整根删除' }
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: '不在工作空间根之下（可能是用户手配的真实项目目录）' }
  }
  return { ok: true }
}

/** 去重（Windows 大小写不敏感）。 */
function dedupePaths(list: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of list) {
    const dir = raw.trim()
    if (dir === '') continue
    const key = process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

/** `child` 是否在 `parent` 目录内（含同一目录）。 */
function isUnderPath(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 把 `IN (?,?,…)` 的占位符按批拼出来（空数组由调用方提前 return）。 */
function placeholders(n: number): string {
  return new Array(n).fill('?').join(',')
}

// 删除确认弹框的「影响预览」契约放在共享层 `domain/types.ts`（前端 @domain 直接引用纯类型），
// 这里只做实现与转发。判定与真正的 purge 共用 `assertRemovableDir` / `snapshot*` / 同一批表，
// 保证「弹框说删什么」= 「真删什么」。

export interface EmployeePurgeDeps {
  readonly db: IAppDb
  /** 宿主会话清理桥；缺省 = 宿主未装配（只清业务库与目录，日志 warn）。 */
  readonly sessionPurge?: DasepSessionPurgePort | undefined
}

export interface EmployeePurge {
  snapshotEmployee(employeeId: string): Promise<EmployeePurgeSnapshot>
  purgeEmployee(snapshot: EmployeePurgeSnapshot): Promise<PurgeReport>
  snapshotTeam(teamId: string): Promise<TeamPurgeSnapshot>
  purgeTeam(snapshot: TeamPurgeSnapshot): Promise<PurgeReport>
  snapshotTask(taskId: string): Promise<TaskPurgeSnapshot>
  purgeTask(snapshot: TaskPurgeSnapshot): Promise<PurgeReport>
  /** 删除员工前的影响预览（只读，不改任何东西）。 */
  previewEmployee(employeeId: string): Promise<PurgePreview>
  /** 删除群前的影响预览（只读）。 */
  previewTeam(teamId: string): Promise<PurgePreview>
  /** 删除单个任务前的影响预览（只读）。 */
  previewTask(taskId: string): Promise<PurgePreview>
}

/** 报告的可变形态（构造期间用；对外只暴露 readonly）。 */
interface MutableReport {
  sessionsRequested: number
  sessionsDeleted: number
  sessionFailures: { sessionId: string; error: string }[]
  workspacesRemoved: number
  dirsRemoved: string[]
  dirsSkipped: { dir: string; reason: string }[]
  filesRemoved: string[]
  rowsDeleted: Record<string, number>
  warnings: string[]
}

function emptyReport(): MutableReport {
  return {
    sessionsRequested: 0,
    sessionsDeleted: 0,
    sessionFailures: [],
    workspacesRemoved: 0,
    dirsRemoved: [],
    dirsSkipped: [],
    filesRemoved: [],
    rowsDeleted: {},
    warnings: [],
  }
}

export function createEmployeePurge(deps: EmployeePurgeDeps): EmployeePurge {
  const { db } = deps

  /**
   * 按 where 条件清一张表并记账（表不存在 / SQL 失败只 warn，绝不阻断删除主流程）。
   * 先 COUNT 再 DELETE：两条共用同一个 where，报告里能看出「本来就没有」还是「删掉了 N 行」。
   */
  async function clearWhere(report: MutableReport, table: string, where: string, params: unknown[]): Promise<void> {
    try {
      const hits = await db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`, params)
      const n = Number(hits[0]?.c ?? 0)
      await db.exec(`DELETE FROM ${table} WHERE ${where}`, params)
      report.rowsDeleted[table] = (report.rowsDeleted[table] ?? 0) + n
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      report.warnings.push(`${table} 清理失败：${message}`)
      log().warn('删除悬浮表失败（不阻断业务删除）', {
        where: `${WHERE.file}#clearWhere`,
        fields: { table, error: message },
      })
    }
  }

  /**
   * 把满足 where 的行里指向已删员工的列摘掉（置 NULL），任务/工单行本身保留（历史可追溯）。
   * 表不存在 / SQL 失败只 warn，不阻断删除主流程；先 COUNT 再 UPDATE 便于报告核对。
   */
  async function nullWhere(
    report: MutableReport,
    table: string,
    col: string,
    where: string,
    params: unknown[],
  ): Promise<void> {
    try {
      const hits = await db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`, params)
      const n = Number(hits[0]?.c ?? 0)
      if (n > 0) await db.exec(`UPDATE ${table} SET ${col} = NULL WHERE ${where}`, params)
      report.rowsDeleted[table] = (report.rowsDeleted[table] ?? 0) + n
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      report.warnings.push(`${table}.${col} 引用摘除失败：${message}`)
      log().warn('摘除无外键员工引用失败（不阻断业务删除）', {
        where: `${WHERE.file}#nullWhere`,
        fields: { table, col, error: message },
      })
    }
  }

  /** 会话 id → 清镜像消息 + FTS + IM 回发路由（都无 FK，必须显式清）。 */
  async function clearSessionMirrors(report: MutableReport, sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return
    try {
      await deleteFtsBySessionIds(db, [...sessionIds])
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      report.warnings.push(`FTS 索引清理失败：${message}`)
      log().warn('清理会话 FTS 索引失败（不阻断删除）', {
        where: `${WHERE.file}#clearSessionMirrors`,
        fields: { sessions: sessionIds.length, error: message },
      })
    }
    const ph = placeholders(sessionIds.length)
    await clearWhere(report, 'dasep_session_message', `session_id IN (${ph})`, [...sessionIds])
    await clearWhere(report, 'dasep_im_reply_route', `session_id IN (${ph})`, [...sessionIds])
  }

  /** 递归删目录（只删工作空间根之下的），失败只 warn。 */
  function removeDirs(report: MutableReport, dirs: readonly string[]): void {
    for (const dir of dedupePaths(dirs)) {
      const gate = assertRemovableDir(dir)
      if (!gate.ok) {
        report.dirsSkipped.push({ dir, reason: gate.reason })
        log().warn('跳过目录删除（不在工作空间根之下，可能是用户手配目录）', {
          where: `${WHERE.file}#removeDirs`,
          fields: { dir, reason: gate.reason },
        })
        continue
      }
      if (!existsSync(dir)) continue
      try {
        rmSync(dir, { recursive: true, force: true })
        report.dirsRemoved.push(dir)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        report.warnings.push(`目录删除失败：${dir}（${message}）`)
        log().warn('目录删除失败（不阻断业务删除，留下孤儿目录）', {
          where: `${WHERE.file}#removeDirs`,
          fields: { dir, error: message },
        })
      }
    }
  }

  /** 调宿主桥清 DSH 侧会话；桥缺失 / 报错都只降级（业务删除已经完成）。 */
  async function purgeSessions(
    report: MutableReport,
    sessionIds: readonly string[],
    cwdPrefixes: readonly string[],
  ): Promise<void> {
    const bridge = deps.sessionPurge
    const ids = [...new Set(sessionIds.filter((sid) => typeof sid === 'string' && sid.trim() !== ''))]
    report.sessionsRequested = ids.length
    if (bridge === undefined) {
      if (ids.length > 0 || cwdPrefixes.length > 0) {
        report.warnings.push(
          `宿主会话清理桥未装配，${ids.length} 条会话的落盘数据未删（重启 DSH 后 dasep-session-delete 会提供 dasepSessionPurge）`,
        )
        log().warn('宿主会话清理桥未装配，跳过 DSH 会话落盘清理（只删了业务库与目录）', {
          where: `${WHERE.file}#purgeSessions`,
          fields: { sessions: ids.length, prefixes: cwdPrefixes.length },
        })
      }
      return
    }
    try {
      const result = await bridge.purgeSessions({
        sessionIds: ids,
        cwdPrefixes: [...cwdPrefixes],
        removeWorkspaces: true,
      })
      report.sessionsDeleted = result.deleted.length
      report.workspacesRemoved = result.workspacesRemoved
      for (const f of result.failed) report.sessionFailures.push({ sessionId: f.sessionId, error: f.error })
      if (result.failed.length > 0) {
        report.warnings.push(`${result.failed.length} 条会话删除失败（详见 sessionFailures）`)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      report.warnings.push(`宿主会话清理桥调用失败：${message}`)
      log().warn('宿主会话清理桥调用失败（业务删除已完成，落盘数据可能残留）', {
        where: `${WHERE.file}#purgeSessions`,
        fields: { sessions: ids.length, prefixes: cwdPrefixes.length, error: message },
      })
    }
  }

  /** 团队根目录：库里有手配值就用它，否则按名字算默认值。 */
  async function teamRootOf(teamId: string): Promise<string | undefined> {
    try {
      const rows = await db.query<{ name: string; workspace_path: string | null }>(
        'SELECT name, workspace_path FROM dasep_team WHERE id = ?',
        [teamId],
      )
      const row = rows[0]
      if (row === undefined) return undefined
      const configured = row.workspace_path === null ? '' : row.workspace_path.trim()
      return configured !== '' ? configured : defaultTeamWorkspace(row.name)
    } catch (err) {
      log().warn('读团队工作空间失败（跳过目录清理）', {
        where: `${WHERE.file}#teamRootOf`,
        fields: { teamId, error: err instanceof Error ? err.message : String(err) },
      })
      return undefined
    }
  }

  // -------------------------------------------------------------------------
  // 员工
  // -------------------------------------------------------------------------
  async function snapshotEmployee(employeeId: string): Promise<EmployeePurgeSnapshot> {
    let sessionIds: string[] = []
    let extraDirs: string[] = []
    const employeeDir = defaultEmployeeWorkspace(employeeId)
    try {
      const rows = await db.query<{ session_id: string; cwd: string | null }>(
        'SELECT session_id, cwd FROM dasep_employee_session WHERE employee_id = ?',
        [employeeId],
      )
      sessionIds = rows.map((r) => String(r.session_id)).filter((s) => s !== '')
      // 记过 cwd 的也一并纳入 —— 但**只收该员工自己目录之下**的（资源目录改过 / 老会话留在旧根）。
      //
      // ⚠️ 必须过滤：员工的 chat_kind='team' / 'task' 映射行 cwd 指向**团队**工作空间
      // （`team-*/shared`、`team-*/tasks/*`）。把这些目录当 cwdPrefix 传下去，宿主会按前缀
      // 把整支团队的会话、甚至整个团队目录一起删掉 —— 删一个员工等于删掉一个群。
      // 群/任务目录里的会话只按**显式 sessionId** 删（映射行本来就逐条记着）。
      extraDirs = rows
        .map((r) => (r.cwd === null ? '' : String(r.cwd)))
        .filter((d) => d !== '' && isUnderPath(d, employeeDir))
    } catch (err) {
      log().warn('取员工会话快照失败（后续只按默认目录清理）', {
        where: `${WHERE.file}#snapshotEmployee`,
        fields: { employeeId, error: err instanceof Error ? err.message : String(err) },
      })
    }
    return {
      employeeId,
      sessionIds,
      dirs: dedupePaths([employeeDir, ...extraDirs]),
    }
  }

  async function purgeEmployee(snapshot: EmployeePurgeSnapshot): Promise<PurgeReport> {
    const { employeeId } = snapshot
    const report = emptyReport()
    // 悬浮表（无 FK 指向员工）：不删就是「指向不存在员工的幽灵行」。
    await clearWhere(report, 'dasep_lead_intent', 'lead_employee_id = ?', [employeeId])
    await clearWhere(report, 'dasep_employee_inbox_queue', 'employee_id = ?', [employeeId])
    await clearWhere(report, 'dasep_personal_task', 'employee_id = ?', [employeeId])
    // 常驻职责挂在 employee_id（无 FK 指向员工）：删人后 60s 巡检仍会 tick 到指向不存在员工的职责。
    // describeEmployee 预览已逐条列出这一组，实际清理必须跟上，否则「预览说删、实际没删」。
    await clearWhere(report, 'dasep_employee_routine', 'employee_id = ?', [employeeId])
    await clearWhere(report, 'dasep_im_binding', "target_kind = 'employee' AND target_id = ?", [employeeId])
    await clearWhere(report, 'dasep_im_last_target', "target_kind = 'employee' AND target_id = ?", [employeeId])
    // 任务 / 工单里无 FK 的员工引用：任务行保留作历史，但把已删员工从转派前负责人、回收冷却人、
    // 执行记录、工单负责人上摘掉，避免看板 / 冷却 / 转派文案再指向不存在的员工
    // （dasep_task.owner_id 由 FK ON DELETE SET NULL 处理，这里不用重复）。
    await nullWhere(report, 'dasep_task', 'delegated_from_owner_id', 'delegated_from_owner_id = ?', [employeeId])
    await nullWhere(report, 'dasep_task', 'last_reclaim_owner_id', 'last_reclaim_owner_id = ?', [employeeId])
    await nullWhere(report, 'dasep_task_attempt', 'employee_id', 'employee_id = ?', [employeeId])
    await nullWhere(report, 'dasep_ticket', 'owner_employee_id', 'owner_employee_id = ?', [employeeId])
    // 邮箱：发给该员工、或由该员工发出的悬浮消息（无 FK）。
    await clearWhere(report, 'dasep_mailbox', 'mailbox = ? OR sender = ?', [employeeId, employeeId])
    // 映射行（FK 已级联，这里显式清一遍：试聊/任务行同样归属该员工）。
    await clearWhere(report, 'dasep_employee_session', 'employee_id = ?', [employeeId])
    await clearSessionMirrors(report, snapshot.sessionIds)
    // DSH 侧会话：按 id + 目录前缀双路（目录前缀能补漏记的会话）。
    await purgeSessions(report, snapshot.sessionIds, snapshot.dirs)
    removeDirs(report, snapshot.dirs)
    // 该员工在每个群里的成员记忆 `teams/<teamId>/<employeeId>.md`（挂在群的目录下，
    // 不随 employees/<id>/ 一起删）。群还在、人没了 → 这些文件没有任何入口能再删掉。
    report.filesRemoved.push(...removeEmployeeTeamMemories(employeeId))
    log().info('员工删除级联清理完成', {
      where: `${WHERE.file}#purgeEmployee`,
      fields: {
        employeeId,
        sessions: report.sessionsDeleted,
        dirs: report.dirsRemoved.length,
        files: report.filesRemoved.length,
        rows: report.rowsDeleted,
        warnings: report.warnings.length,
      },
    })
    return report
  }

  // -------------------------------------------------------------------------
  // 群（团队）
  // -------------------------------------------------------------------------
  async function snapshotTeam(teamId: string): Promise<TeamPurgeSnapshot> {
    let sessionIds: string[] = []
    let taskIds: string[] = []
    try {
      const chatRows = await db.query<{ session_id: string }>(
        "SELECT session_id FROM dasep_employee_session WHERE chat_kind = 'team' AND session_key = ?",
        [teamId],
      )
      const taskRows = await db.query<{ id: string }>('SELECT id FROM dasep_task WHERE team_id = ?', [teamId])
      taskIds = taskRows.map((r) => String(r.id))
      const taskSessionRows = taskIds.length === 0
        ? []
        : await db.query<{ session_id: string }>(
          `SELECT session_id FROM dasep_employee_session
            WHERE chat_kind = 'task' AND session_key IN (${placeholders(taskIds.length)})`,
          taskIds,
        )
      sessionIds = [...chatRows, ...taskSessionRows]
        .map((r) => String(r.session_id))
        .filter((s) => s !== '')
    } catch (err) {
      log().warn('取团队会话快照失败（后续只按目录前缀清理）', {
        where: `${WHERE.file}#snapshotTeam`,
        fields: { teamId, error: err instanceof Error ? err.message : String(err) },
      })
    }
    const root = await teamRootOf(teamId)
    return { teamId, sessionIds, taskIds, dirs: root === undefined ? [] : [root] }
  }

  async function purgeTeam(snapshot: TeamPurgeSnapshot): Promise<PurgeReport> {
    const { teamId } = snapshot
    const report = emptyReport()
    await clearWhere(report, 'dasep_lead_intent', 'team_id = ?', [teamId])
    await clearWhere(report, 'dasep_employee_inbox_queue', 'team_id = ?', [teamId])
    await clearWhere(report, 'dasep_im_binding', "target_kind = 'team' AND target_id = ?", [teamId])
    await clearWhere(report, 'dasep_im_last_target', "target_kind = 'team' AND target_id = ?", [teamId])
    // 任务会话映射：chat_kind='task' 的行没有 team FK，删群不会带走（历史实现只置 closed）。
    if (snapshot.taskIds.length > 0) {
      await clearWhere(
        report,
        'dasep_employee_session',
        `chat_kind = 'task' AND session_key IN (${placeholders(snapshot.taskIds.length)})`,
        [...snapshot.taskIds],
      )
    }
    // 群维度子会话映射（removeAllTeamSessions 已清，显式再清一遍保持幂等）。
    await clearWhere(report, 'dasep_employee_session', "chat_kind = 'team' AND session_key = ?", [teamId])
    await clearSessionMirrors(report, snapshot.sessionIds)
    await purgeSessions(report, snapshot.sessionIds, snapshot.dirs)
    removeDirs(report, snapshot.dirs)
    log().info('群删除级联清理完成', {
      where: `${WHERE.file}#purgeTeam`,
      fields: {
        teamId,
        sessions: report.sessionsDeleted,
        tasks: snapshot.taskIds.length,
        dirs: report.dirsRemoved.length,
        rows: report.rowsDeleted,
        warnings: report.warnings.length,
      },
    })
    return report
  }

  // -------------------------------------------------------------------------
  // 任务
  // -------------------------------------------------------------------------
  async function snapshotTask(taskId: string): Promise<TaskPurgeSnapshot> {
    let sessionIds: string[] = []
    let dirs: string[] = []
    try {
      const rows = await db.query<{ session_id: string }>(
        "SELECT session_id FROM dasep_employee_session WHERE chat_kind = 'task' AND session_key = ?",
        [taskId],
      )
      sessionIds = rows.map((r) => String(r.session_id)).filter((s) => s !== '')
    } catch (err) {
      log().warn('取任务会话快照失败（只按目录清理）', {
        where: `${WHERE.file}#snapshotTask`,
        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
      })
    }
    try {
      const rows = await db.query<{ team_id: string; title: string }>(
        'SELECT team_id, title FROM dasep_task WHERE id = ?',
        [taskId],
      )
      const row = rows[0]
      if (row !== undefined) {
        const root = await teamRootOf(String(row.team_id))
        if (root !== undefined) dirs = [taskDirUnder(root, taskId, String(row.title))]
      }
    } catch (err) {
      log().warn('取任务工作目录失败（跳过目录清理）', {
        where: `${WHERE.file}#snapshotTask`,
        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
      })
    }
    return { taskId, sessionIds, dirs }
  }

  async function purgeTask(snapshot: TaskPurgeSnapshot): Promise<PurgeReport> {
    const { taskId } = snapshot
    const report = emptyReport()
    await clearWhere(report, 'dasep_employee_session', "chat_kind = 'task' AND session_key = ?", [taskId])
    await clearSessionMirrors(report, snapshot.sessionIds)
    await purgeSessions(report, snapshot.sessionIds, snapshot.dirs)
    removeDirs(report, snapshot.dirs)
    log().info('任务删除级联清理完成', {
      where: `${WHERE.file}#purgeTask`,
      fields: {
        taskId,
        sessions: report.sessionsDeleted,
        dirs: report.dirsRemoved.length,
        rows: report.rowsDeleted,
        warnings: report.warnings.length,
      },
    })
    return report
  }

  // -------------------------------------------------------------------------
  // 删除前的影响预览（只读；与 purge 共用同一套判定，保证弹框说的就是真删的）
  // -------------------------------------------------------------------------
  /** 单表计数；表不存在 / SQL 失败一律 0（预览不能因为一张副表把弹框搞挂）。 */
  async function countOf(sql: string, params: readonly unknown[]): Promise<number> {
    try {
      const rows = await db.query<{ c: number }>(sql, [...params])
      return Number(rows[0]?.c ?? 0)
    } catch {
      return 0
    }
  }

  /** 路径缩短成 `~/…`（弹框里不必暴露完整用户名），分隔符统一正向。 */
  function shortPath(path: string): string {
    const home = (process.env.USERPROFILE ?? process.env.HOME ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    const flat = path.replace(/\\/g, '/')
    if (home !== '' && flat.toLowerCase().startsWith(home.toLowerCase())) return `~${flat.slice(home.length)}`
    return flat
  }

  /** 目录在预览里的措辞：会删 / 磁盘保留（不在工作空间根下）/ 当前不存在。 */
  function dirPreview(dir: string): { text: string; kept: boolean; missing: boolean } {
    const gate = assertRemovableDir(dir)
    if (!gate.ok) {
      return { text: `${shortPath(dir)}　→ 磁盘文件保留（${gate.reason}）`, kept: true, missing: false }
    }
    if (!existsSync(dir)) return { text: shortPath(dir), kept: false, missing: true }
    return { text: shortPath(dir), kept: false, missing: false }
  }

  async function previewEmployee(employeeId: string): Promise<PurgePreview> {
    const removes: PurgePreviewGroup[] = []
    const keeps: PurgePreviewGroup[] = []
    const highlights: string[] = []
    const blockers: string[] = []

    let name = employeeId
    let status = 'active'
    let isBuiltin = false
    try {
      const rows = await db.query<{ name: string; status: string; is_builtin: number }>(
        'SELECT name, status, is_builtin FROM dasep_employee WHERE id = ?',
        [employeeId],
      )
      const row = rows[0]
      if (row === undefined) {
        blockers.push('该员工不存在（可能已被删除）')
      } else {
        name = String(row.name)
        status = String(row.status)
        isBuiltin = Number(row.is_builtin) === 1
      }
    } catch (err) {
      log().warn('预览员工删除：读员工失败（继续按默认口径预览）', {
        where: `${WHERE.file}#previewEmployee`,
        fields: { employeeId, error: err instanceof Error ? err.message : String(err) },
      })
    }
    if (isBuiltin) blockers.push(`「${name}」是系统内置员工，不可删除；如需下线请改用停用`)
    else if (status !== 'disabled') blockers.push(`「${name}」还在职，需要先停用才能删除`)

    // 会话：分类计数用 group by，总数以 snapshot 为准（purge 实际就删这些 id）。
    const snapshot = await snapshotEmployee(employeeId)
    const kindLabel: Record<string, string> = { chat: '单聊', test: '试聊', team: '群聊上下文', task: '任务会话' }
    const sessionItems: string[] = []
    try {
      const rows = await db.query<{ chat_kind: string; c: number }>(
        'SELECT chat_kind, COUNT(*) AS c FROM dasep_employee_session WHERE employee_id = ? GROUP BY chat_kind',
        [employeeId],
      )
      for (const row of rows) {
        const n = Number(row.c)
        if (n <= 0) continue
        sessionItems.push(`${kindLabel[String(row.chat_kind)] ?? String(row.chat_kind)}：${String(n)} 条`)
      }
    } catch {
      /* 分类拿不到就只报总数 */
    }
    if (snapshot.sessionIds.length > 0) {
      highlights.push(`${String(snapshot.sessionIds.length)} 条会话`)
      sessionItems.push('DSH 落盘的会话文件（session.vN.jsonl.zstd）+ 投影缓存 + 消息镜像 + 检索索引一并删除')
      removes.push({ label: '聊天会话', items: sessionItems })
    }

    // 业务库关联数据（这些表都没有跨表 FK 指向员工，不删就是幽灵行；skill/capability 走 FK 级联）
    const business: string[] = []
    const addCount = (n: number, text: string): void => {
      if (n > 0) business.push(`${text}：${String(n)}`)
    }
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_employee_skill WHERE employee_id = ?', [employeeId]), '技能关联（dasep_employee_skill）')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_employee_capability WHERE employee_id = ?', [employeeId]), '工具能力（dasep_employee_capability）')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_employee_routine WHERE employee_id = ?', [employeeId]), '常驻职责（dasep_employee_routine）')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_employee_inbox_queue WHERE employee_id = ?', [employeeId]), '收件箱排队消息')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_personal_task WHERE employee_id = ?', [employeeId]), '个人待办')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_lead_intent WHERE lead_employee_id = ?', [employeeId]), '管家意图记录')
    addCount(await countOf("SELECT COUNT(*) AS c FROM dasep_im_binding WHERE target_kind = 'employee' AND target_id = ?", [employeeId]), 'IM（Q箱）绑定')
    addCount(await countOf("SELECT COUNT(*) AS c FROM dasep_im_last_target WHERE target_kind = 'employee' AND target_id = ?", [employeeId]), 'IM 最近会话记录')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_task WHERE delegated_from_owner_id = ?', [employeeId]), '任务转派前负责人记录')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_task WHERE last_reclaim_owner_id = ?', [employeeId]), '任务回收冷却人记录')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_task_attempt WHERE employee_id = ?', [employeeId]), '任务执行记录')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_ticket WHERE owner_employee_id = ?', [employeeId]), '工单负责记录')
    addCount(await countOf('SELECT COUNT(*) AS c FROM dasep_mailbox WHERE mailbox = ? OR sender = ?', [employeeId, employeeId]), '邮箱悬浮消息')
    if (business.length > 0) removes.push({ label: '业务库关联数据', items: business })

    // 群内成员身份 + 他在各群的记忆文件
    try {
      const rows = await db.query<{ name: string }>(
        'SELECT t.name AS name FROM dasep_team_member m JOIN dasep_team t ON t.id = m.team_id WHERE m.employee_id = ? ORDER BY t.name',
        [employeeId],
      )
      if (rows.length > 0) {
        highlights.push(`${String(rows.length)} 个群`)
        removes.push({
          label: '群聊成员身份',
          items: rows.map((r) => `「${String(r.name)}」：移除他的成员行与群内记忆文件（群本身和其他成员保留）`),
        })
      }
    } catch {
      /* 群查询失败不阻断 */
    }
    const memories = listEmployeeTeamMemories(employeeId).map(shortPath)
    if (memories.length > 0) {
      removes.push({ label: '群内成员记忆文件（每个群一份）', items: memories })
    }

    // 工作空间目录：只有落在系统工作空间根下的才会递归删
    const dirItems: string[] = []
    const keptDirs: string[] = []
    for (const dir of snapshot.dirs) {
      const view = dirPreview(dir)
      if (view.kept) keptDirs.push(view.text)
      else if (!view.missing) dirItems.push(view.text)
    }
    if (dirItems.length > 0) {
      highlights.push('单聊工作空间')
      removes.push({ label: '工作空间目录（含全部文件与产物）', items: dirItems })
    }
    if (keptDirs.length > 0) keeps.push({ label: '不在系统工作空间根下的目录（磁盘文件保留）', items: keptDirs })

    // 员工长期状态目录（SELF.md）
    const selfFile = employeeSelfPath(employeeId)
    if (selfFile !== '') {
      removes.push({
        label: '员工长期状态目录',
        items: [`${shortPath(dirname(selfFile))}　（含 SELF.md 个人长期记忆）`],
      })
    }

    // 保留：他当 Lead 的群、审计、名字登记
    try {
      const rows = await db.query<{ name: string }>(
        'SELECT name FROM dasep_team WHERE lead_employee_id = ? ORDER BY name',
        [employeeId],
      )
      if (rows.length > 0) {
        keeps.push({
          label: '他担任 Lead 的群（群保留）',
          items: rows.map((r) => `「${String(r.name)}」：只把 Lead 置空，需要你另行指定新的 Lead`),
        })
      }
    } catch {
      /* 忽略 */
    }
    keeps.push({
      label: '固定保留',
      items: [
        '审计流水 dasep_audit（「谁在何时删了什么」要能事后查）',
        '名字登记 dasep_roster_name（该名字永久不复用）',
        '其他员工与他们的会话、记忆、工作空间',
      ],
    })

    if (highlights.length === 0) highlights.push('没有发现该员工名下的会话或工作空间')
    return { kind: 'employee', id: employeeId, name, highlights, removes, keeps, blockers }
  }

  async function previewTeam(teamId: string): Promise<PurgePreview> {
    const removes: PurgePreviewGroup[] = []
    const keeps: PurgePreviewGroup[] = []
    const highlights: string[] = []
    const blockers: string[] = []

    let name = teamId
    let configuredPath = ''
    try {
      const rows = await db.query<{ name: string; workspace_path: string | null }>(
        'SELECT name, workspace_path FROM dasep_team WHERE id = ?',
        [teamId],
      )
      const row = rows[0]
      if (row === undefined) blockers.push('该群不存在（可能已被删除）')
      else {
        name = String(row.name)
        configuredPath = row.workspace_path === null ? '' : String(row.workspace_path).trim()
      }
    } catch (err) {
      log().warn('预览删群：读群失败（继续按默认口径预览）', {
        where: `${WHERE.file}#previewTeam`,
        fields: { teamId, error: err instanceof Error ? err.message : String(err) },
      })
    }

    const snapshot = await snapshotTeam(teamId)

    // 成员
    let employeeCount = 0
    try {
      const rows = await db.query<{ name: string }>(
        'SELECT e.name AS name FROM dasep_team_member m JOIN dasep_employee e ON e.id = m.employee_id WHERE m.team_id = ? ORDER BY e.name',
        [teamId],
      )
      employeeCount = rows.length
      const humanCount = await countOf("SELECT COUNT(*) AS c FROM dasep_team_member WHERE team_id = ? AND member_type = 'human'", [teamId])
      highlights.push(`${String(employeeCount)} 名数字员工${humanCount > 0 ? ` / ${String(humanCount)} 位真人` : ''}`)
      removes.push({
        label: '群成员关系',
        items: [
          ...rows.map((r) => `数字员工「${String(r.name)}」：移出本群（员工本身保留）`),
          ...(humanCount > 0 ? [`真人成员：${String(humanCount)} 位`] : []),
        ],
      })
    } catch {
      /* 忽略 */
    }

    // 群聊消息 / 任务 / 会议 / 会话
    const chatCount = await countOf('SELECT COUNT(*) AS c FROM dasep_chat_message WHERE team_id = ?', [teamId])
    if (chatCount > 0) {
      highlights.push(`${String(chatCount)} 条群聊消息`)
      removes.push({ label: '群聊消息', items: [`dasep_chat_message：${String(chatCount)} 条（含派单播报、模型回执）`] })
    }
    if (snapshot.taskIds.length > 0) {
      highlights.push(`${String(snapshot.taskIds.length)} 个任务`)
      let titles: string[] = []
      try {
        const rows = await db.query<{ title: string }>(
          'SELECT title FROM dasep_task WHERE team_id = ? ORDER BY created_at DESC LIMIT 8',
          [teamId],
        )
        titles = rows.map((r) => String(r.title))
      } catch {
        /* 忽略 */
      }
      removes.push({
        label: '任务与任务会话',
        items: [
          `任务 ${String(snapshot.taskIds.length)} 个${titles.length > 0 ? `：${titles.join('、')}${snapshot.taskIds.length > titles.length ? '…' : ''}` : ''}`,
          '每个任务的任务会话（DSH 会话文件 + 消息镜像）与 tasks/ 下的产物目录一并删除',
        ],
      })
    }
    const meetingCount = await countOf('SELECT COUNT(*) AS c FROM dasep_meeting WHERE team_id = ?', [teamId])
    if (meetingCount > 0) {
      highlights.push(`${String(meetingCount)} 场会议`)
      removes.push({ label: '会议', items: [`dasep_meeting：${String(meetingCount)} 场（含会议发言记录）`] })
    }
    if (snapshot.sessionIds.length > 0) {
      highlights.push(`${String(snapshot.sessionIds.length)} 条会话`)
      removes.push({
        label: '群会话',
        items: [`${String(snapshot.sessionIds.length)} 条 DSH 会话（群聊上下文 + 各任务会话）：会话文件、投影缓存、消息镜像、检索索引一并删除`],
      })
    }

    // 群记忆目录：TEAM.md + 每个成员的记忆 md
    const memoryItems: string[] = []
    if (teamStatePath(teamId) !== '') {
      memoryItems.push(`${shortPath(teamStatePath(teamId))}　（群长期记忆 TEAM.md）`)
    }
    let memberMemoryCount = 0
    try {
      const rows = await db.query<{ employee_id: string }>(
        "SELECT employee_id FROM dasep_team_member WHERE team_id = ? AND member_type = 'employee'",
        [teamId],
      )
      for (const row of rows) {
        const file = teamMemberStatePath(teamId, String(row.employee_id))
        if (file !== '' && existsSync(file)) memberMemoryCount += 1
      }
    } catch {
      /* 忽略 */
    }
    if (memberMemoryCount > 0) {
      memoryItems.push(`${String(memberMemoryCount)} 个成员记忆文件（teams/<群>/<员工>.md）`)
    }
    if (memoryItems.length > 0) {
      removes.push({ label: '群长期记忆目录', items: memoryItems })
    }

    // 工作空间：系统托管目录整棵删；手配真实目录只清 DSH 侧
    const root = await teamRootOf(teamId)
    if (root !== undefined && root !== '') {
      const view = dirPreview(root)
      if (view.kept) {
        keeps.push({
          label: '群工作空间（你手配的真实目录，磁盘文件保留）',
          items: [
            view.text,
            '只清 DSH 里的会话与工作空间登记；目录里的文件、代码、产物原样保留',
          ],
        })
      } else if (view.missing) {
        keeps.push({
          label: '群工作空间（磁盘目录当前不存在）',
          items: [view.text, '只摘掉 DSH 里的工作空间登记，没有文件需要删除'],
        })
      } else {
        const sub: string[] = [view.text]
        const shared = teamSharedDir(root)
        if (existsSync(shared)) sub.push(`${shortPath(shared)}　（群聊共享区）`)
        if (snapshot.taskIds.length > 0) {
          sub.push(`tasks/ 下 ${String(snapshot.taskIds.length)} 个任务产物目录`)
        }
        removes.push({ label: '群工作空间目录（整棵删除，含全部文件）', items: sub })
      }
    }

    keeps.push({
      label: '固定保留',
      items: [
        '数字员工本身：只移出本群，员工的个人长期记忆（SELF.md）与其他群不受影响',
        '审计流水 dasep_audit（删了什么要能事后查）',
        '群名字登记 dasep_roster_name（该名字永久不复用）',
      ],
    })

    if (configuredPath !== '') {
      // 已手配过目录的群，明确点出「配置值是哪来的」，避免用户以为是默认目录。
      keeps.push({ label: '备注', items: [`本群工作空间由创建/设置时手工指定：${shortPath(configuredPath)}`] })
    }
    if (highlights.length === 0) highlights.push('没有发现该群名下的消息、任务或工作空间')
    return { kind: 'team', id: teamId, name, highlights, removes, keeps, blockers }
  }

  async function previewTask(taskId: string): Promise<PurgePreview> {
    const removes: PurgePreviewGroup[] = []
    const keeps: PurgePreviewGroup[] = []
    const highlights: string[] = []
    const blockers: string[] = []

    let title = taskId
    let teamId = ''
    let teamName = ''
    let status = ''
    let ownerId = ''
    let ownerName = ''
    let blockedBy: string[] = []
    try {
      const rows = await db.query<{
        title: string
        team_id: string
        status: string
        owner_id: string | null
        blocked_by: string
      }>('SELECT title, team_id, status, owner_id, blocked_by FROM dasep_task WHERE id = ?', [taskId])
      const row = rows[0]
      if (row === undefined) {
        blockers.push('该任务不存在（可能已被删除）')
      } else {
        title = String(row.title)
        teamId = String(row.team_id)
        status = String(row.status)
        ownerId = row.owner_id === null ? '' : String(row.owner_id)
        try {
          const parsed: unknown = JSON.parse(String(row.blocked_by))
          if (Array.isArray(parsed)) blockedBy = parsed.filter((v): v is string => typeof v === 'string')
        } catch {
          /* 坏 JSON 按无依赖处理（读取侧同样口径） */
        }
      }
    } catch (err) {
      log().warn('预览任务删除：读任务失败（继续按默认口径预览）', {
        where: `${WHERE.file}#previewTask`,
        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
      })
    }

    if (teamId !== '') {
      try {
        const rows = await db.query<{ name: string }>('SELECT name FROM dasep_team WHERE id = ?', [teamId])
        if (rows[0] !== undefined) teamName = String(rows[0].name)
      } catch {
        /* 忽略 */
      }
    }
    if (ownerId !== '') {
      try {
        const rows = await db.query<{ name: string }>('SELECT name FROM dasep_employee WHERE id = ?', [ownerId])
        if (rows[0] !== undefined) ownerName = String(rows[0].name)
      } catch {
        /* 忽略 */
      }
    }

    // 2026-11-27（删主任务同时删子任务）：预览范围必须与 taskRemove 的级联范围一致。
    // 只取精简列（与 TaskBoard.groupTasks 同判据），失败则退回「只预览本任务」。
    const subtree: { id: string; title: string; status: string; parentTaskId: string | null; blockedBy: string[] }[] = []
    if (teamId !== '') {
      try {
        const rows = await db.query<{
          id: string
          title: string
          status: string
          parent_task_id: string | null
          blocked_by: string
        }>('SELECT id, title, status, parent_task_id, blocked_by FROM dasep_task WHERE team_id = ?', [teamId])
        for (const row of rows) {
          let blockedBy: string[] = []
          try {
            const parsed: unknown = JSON.parse(String(row.blocked_by))
            if (Array.isArray(parsed)) blockedBy = parsed.filter((v): v is string => typeof v === 'string')
          } catch {
            /* 坏 JSON 按无依赖处理（与读取侧一致） */
          }
          subtree.push({
            id: String(row.id),
            title: String(row.title),
            status: String(row.status),
            parentTaskId: row.parent_task_id == null ? null : String(row.parent_task_id),
            blockedBy,
          })
        }
      } catch (err) {
        log().warn('预览任务删除：读子树失败（只预览本任务）', {
          where: `${WHERE.file}#previewTask.subtree`,
          fields: { taskId, error: err instanceof Error ? err.message : String(err) },
        })
      }
    }
    const { descendants } = collectTaskSubtree(subtree, taskId)
    const removingIds = new Set([taskId, ...descendants.map((d) => d.id)])

    const statusLabel: Record<string, string> = {
      pending: '待认领',
      in_progress: '进行中',
      completed: '已完成',
      cancelled: '已叫停',
      dead_letter: '投递失败',
    }
    if (teamName !== '') highlights.push(`所属群「${teamName}」`)
    if (status !== '') highlights.push(statusLabel[status] ?? status)
    if (ownerName !== '') highlights.push(`负责人「${ownerName}」`)
    else if (ownerId !== '') highlights.push('负责人：员工已不存在')

    // 整棵子树都要取快照（必须在删库前）：子任务也有自己的会话与任务工作目录。
    const snapshots = await Promise.all(
      [taskId, ...descendants.map((d) => d.id)].map(async (mid) => ({
        taskId: mid,
        snapshot: await snapshotTask(mid),
      })),
    )
    const allSessionIds = snapshots.flatMap((s) => s.snapshot.sessionIds)
    const allDirs = snapshots.flatMap((s) => s.snapshot.dirs)

    // 依赖阻断：子树内部的 blockedBy 随子树一起删，不算阻断；只看集合外的任务，
    // 与 taskRemove 同一判据。子树查询失败时退回旧的 SQL 判据，避免预览放行、真删报错。
    let dependents: string[] = []
    if (subtree.length > 0) {
      dependents = subtree
        .filter((t) => !removingIds.has(t.id) && t.blockedBy.some((dep) => removingIds.has(dep)))
        .map((t) => t.title)
    } else if (teamId !== '') {
      try {
        const rows = await db.query<{ title: string; blocked_by: string }>(
          'SELECT title, blocked_by FROM dasep_task WHERE team_id = ? AND id <> ?',
          [teamId, taskId],
        )
        for (const row of rows) {
          try {
            const parsed: unknown = JSON.parse(String(row.blocked_by))
            if (Array.isArray(parsed) && parsed.includes(taskId)) dependents.push(String(row.title))
          } catch {
            /* 忽略坏 JSON */
          }
        }
      } catch {
        /* 依赖查询失败不阻断预览 */
      }
    }
    if (dependents.length > 0) {
      blockers.push(
        `任务及其子任务被集合外 ${dependents.length} 个任务依赖（${dependents.map((t) => `「${t}」`).join('、')}），需先解除依赖或删除后继任务`,
      )
    }

    if (descendants.length > 0) {
      const sample = descendants.slice(0, 3).map((d) => `「${d.title}」`).join('、')
      highlights.push(
        `还有 ${String(descendants.length)} 个子任务会一起删除（${sample}${descendants.length > 3 ? ' 等' : ''}）`,
      )
    }
    removes.push({
      label: '任务记录',
      items: [
        `dasep_task：${String(removingIds.size)} 行（主任务 1 + 子任务 ${String(descendants.length)}；标题、描述、检查点、交付小结、求助与验收记录全部字段）`,
      ],
    })
    if (descendants.length > 0) {
      removes.push({
        label: '一并删除的子任务',
        items: descendants.map((d) => {
          const label = statusLabel[d.status] ?? d.status
          return `${d.title}（${label}）`
        }),
      })
    }

    const sessionItems: string[] = []
    if (allSessionIds.length > 0) {
      highlights.push(`${String(allSessionIds.length)} 条任务会话（含子任务）`)
      sessionItems.push(
        `${String(allSessionIds.length)} 条 DSH 会话（主任务与子任务）`,
        '会话文件 + 投影缓存 + 消息镜像 + 检索索引一并删除',
      )
      const anyRunning = status === 'in_progress' || descendants.some((d) => d.status === 'in_progress')
      if (anyRunning) sessionItems.push('有任务正在执行：会话会被立即终止，员工下一轮不再看到它')
      removes.push({ label: '任务会话', items: sessionItems })
    }

    const ownDepCount = subtree.length > 0
      ? [taskId, ...descendants.map((d) => d.id)].reduce(
          (n, mid) => n + (subtree.find((t) => t.id === mid)?.blockedBy.length ?? 0),
          0,
        )
      : blockedBy.length
    if (ownDepCount > 0) {
      removes.push({
        label: '依赖关系',
        items: [`本组任务对 ${String(ownDepCount)} 个前置任务的依赖记录（前置任务本身保留）`],
      })
    }

    for (const dir of allDirs) {
      const view = dirPreview(dir)
      if (view.kept) {
        keeps.push({
          label: '任务工作目录（不在系统工作空间根下，磁盘文件保留）',
          items: [view.text, '只清 DSH 里的会话与登记；目录里的文件与产物原样保留'],
        })
      } else if (view.missing) {
        keeps.push({
          label: '任务工作目录（磁盘目录当前不存在）',
          items: [view.text, '没有文件需要删除，只摘 DSH 登记'],
        })
      } else {
        removes.push({ label: '任务工作目录（整棵删除，含产物与交付文件）', items: [view.text] })
      }
    }

    keeps.push({
      label: '固定保留',
      items: [
        '群聊里的派单播报与聊天记录（dasep_chat_message 不删）',
        '群本身与子树之外的其他任务；群工作空间根目录只摘掉本组任务那一层',
        '审计流水 dasep_audit（「谁在何时删了什么」要能事后查）',
      ],
    })

    if (highlights.length === 0) highlights.push('没有发现该任务及其子任务的会话或工作目录')
    return { kind: 'task', id: taskId, name: title, highlights, removes, keeps, blockers }
  }

  return {
    snapshotEmployee,
    purgeEmployee,
    snapshotTeam,
    purgeTeam,
    snapshotTask,
    purgeTask,
    previewEmployee,
    previewTeam,
    previewTask,
  }
}

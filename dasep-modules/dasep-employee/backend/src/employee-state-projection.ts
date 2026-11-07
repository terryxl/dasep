/**
 * 零成本投影（2026-11-01）：把「任务板真源」投影进团队 TEAM.md。
 *
 * ## 为什么是投影而不是 LLM 蒸馏
 * TEAM.md 需要的是「目标 / 进行中 / 已完成」这些**结构化事实**，而它们的真源就是
 * `dasep_task` 任务板。再跑一次模型去「总结」，既慢又贵，还会把确定的事实总结歪。
 * 所以这里直接从任务板 SELECT 出来拼成模板 —— **零 token、可重现、不会丢**。
 * 定性判断（决策/约定）不在这里生成，由人 / 会议写入（`rewriteTeamState` 会保留）。
 *
 * ## 触发点（单一收口，避免多处调用漂移）
 *  - `task-board-store.complete()` / `cancel()`：任务进入终态 → 重投影；
 *  - `meeting-store.close()`：会议结束（可能改变任务板）→ 重投影。
 *
 * ## 失败口径
 * 投影是**增强项**（给人/模型读的状态摘要，不是真源）：查库/写盘失败一律吞掉，
 * 绝不影响任务完成 / 会议关闭主流程。
 */
import type { IAppDb } from '@dasep-ai/common'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { rewriteSelfState, rewriteTeamState } from './employee-state-store.ts'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.state')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-state-projection.ts' }

/** 单条任务投影行（LEFT JOIN 员工名）。 */
interface ProjectedTaskRow {
    title: string
    status: string
    cancelled_at: number | null
    owner_name: string | null
}

/** 进行中最多列多少条（TEAM.md 是常驻 prompt 段，不限量会挤爆预算）。 */
const MAX_DOING = 30
/** 已完成最多列多少条（只留最近若干条，避免无限增长）。 */
const MAX_DONE = 20

/**
 * 从任务板重投影团队 TEAM.md（覆盖「目标/进行中/已完成」三段，保留人手写的「决策与约定」）。
 *
 * @param db     应用业务库句柄（调用方 store 已持有）
 * @param teamId 团队 UUID（为空 / 团队不存在 → 静默返回）
 */
export async function projectTeamStateFromBoard(db: IAppDb, teamId: string): Promise<void> {
    try {
        if (typeof teamId !== 'string' || teamId === '') return
        const team = (await db.query<{ name: string }>('SELECT name FROM dasep_team WHERE id = ?', [teamId]))[0]
        if (team === undefined) return
        // 任务板最多 256 条（store 上限）；这里取全量再按状态分流，避免漏掉已完成。
        const rows = await db.query<ProjectedTaskRow>(
            `SELECT t.title AS title, t.status AS status, t.cancelled_at AS cancelled_at, e.name AS owner_name
               FROM dasep_task t
               LEFT JOIN dasep_employee e ON e.id = t.owner_id
              WHERE t.team_id = ?
              ORDER BY t.updated_at DESC`,
            [teamId],
        )
        const doing: string[] = []
        const done: string[] = []
        for (const r of rows) {
            const owner = typeof r.owner_name === 'string' && r.owner_name !== '' ? `（${r.owner_name}）` : ''
            const title = typeof r.title === 'string' ? r.title : ''
            if (title === '') continue
            // 2026-11-07 终态分离：done 段只放**真完成**。叫停 / 死信是受控中断，
            // 既不算产出（不进 done），也不算在办（不进 doing）—— 完整记录在任务板，
            // TEAM.md 不该把「放弃」写进「已完成」里骗人。
            if (r.status === 'cancelled' || r.status === 'dead_letter') continue
            if (r.status === 'completed') {
                if (done.length < MAX_DONE) done.push(`${title}${owner}`)
            } else if (doing.length < MAX_DOING) {
                doing.push(`${title}${owner}`)
            }
        }
        rewriteTeamState(teamId, { teamName: team.name, doing, done })
    } catch (err) {
        // 投影是增强项：失败不得影响任务完成 / 会议关闭主流程。
        log().warn('团队状态投影失败（增强项，不影响主流程）', {
            where: `${WHERE.file}#projectTeamStateFromBoard()`,
            teamId,
            error: String(err),
        })
    }
}

/** 单个员工投影的行（任务标题 + 状态 + 所属团队名）。 */
interface ProjectedSelfTaskRow {
    title: string
    status: string
    cancelled_at: number | null
    team_name: string | null
}

/** 员工「手上在办」最多列多少条（SELF.md 是常驻 prompt 段，同样受预算约束）。 */
const MAX_SELF_DOING = 15
/** 员工「最近完成」最多列多少条。 */
const MAX_SELF_DONE = 20

/**
 * 从任务板 + 花名册重投影**单个员工**的 SELF.md（零成本，2026-11-01）。
 *
 * 触发点：任务完成 / 叫停时（owner 的任务集变了）。会议收会也顺带重投影所有相关成员 ——
 * 会议常伴随任务重排，员工的「手上在办」会变。
 *
 * **受长期记忆开关门控**：`long_term_memory = 0` 的员工直接跳过 —— 用户明确关了长期记忆，
 * 系统还在后台往 SELF.md 里攒东西，属于「关了还偷偷记」，是信任问题不是性能问题。
 *
 * 失败口径同 TEAM.md 投影：吞掉，不影响主流程。
 */
export async function projectEmployeeSelfFromBoard(db: IAppDb, employeeId: string): Promise<void> {
    try {
        if (typeof employeeId !== 'string' || employeeId === '') return
        const emp = (await db.query<{ name: string; role: string | null; long_term_memory: number | null }>(
            'SELECT name, role, long_term_memory FROM dasep_employee WHERE id = ?',
            [employeeId],
        ))[0]
        if (emp === undefined) return
        if (Number(emp.long_term_memory ?? 1) === 0) return

        const teams = await db.query<{ name: string }>(
            `SELECT t.name AS name
               FROM dasep_team t
               JOIN dasep_team_member m ON m.team_id = t.id
              WHERE m.member_type = 'employee' AND m.employee_id = ?
              ORDER BY t.name ASC`,
            [employeeId],
        )
        const rows = await db.query<ProjectedSelfTaskRow>(
            `SELECT t.title AS title, t.status AS status, t.cancelled_at AS cancelled_at, tm.name AS team_name
               FROM dasep_task t
               LEFT JOIN dasep_team tm ON tm.id = t.team_id
              WHERE t.owner_id = ?
              ORDER BY t.updated_at DESC`,
            [employeeId],
        )
        const doing: string[] = []
        const done: string[] = []
        // 一次查询按 status 分流（不逐行再查库）：任务 owner 单调少，全量扫一遍最省。
        // 2026-11-07：叫停 / 死信是独立终态，既不进「最近完成」也不进「手上在办」。
        for (const r of rows) {
            const title = typeof r.title === 'string' ? r.title : ''
            if (title === '') continue
            if (r.status === 'cancelled' || r.status === 'dead_letter') continue
            const team = typeof r.team_name === 'string' && r.team_name !== '' ? `（${r.team_name}）` : ''
            if (r.status === 'completed') {
                if (done.length >= MAX_SELF_DONE) continue
                done.push(`${title}${team}`)
            } else if (doing.length < MAX_SELF_DOING) {
                doing.push(`${title}${team}`)
            }
        }
        rewriteSelfState(employeeId, {
            employeeName: emp.name,
            ...(emp.role === null ? {} : { role: emp.role }),
            teams: teams.map((t) => t.name),
            doing,
            done,
        })
    } catch (err) {
        // 同 TEAM.md 投影：增强项，失败不影响主流程。
        log().warn('员工状态投影失败（增强项，不影响主流程）', {
            where: `${WHERE.file}#projectEmployeeSelfFromBoard()`,
            employeeId,
            error: String(err),
        })
    }
}

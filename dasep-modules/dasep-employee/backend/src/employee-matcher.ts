/**
 * 选型匹配服务（P4/S32）—— 把「纯打分」（matching.ts）+「DAO 取数」合成一个可复用入口。
 *
 * 消费点三处（消 M3 死字段）：
 *  ① S33 `team_form` 工具（Lead 自主组群拉人）；
 *  ② Lead 意图消费者指派（`routingPolicy` 生效）；
 *  ③ `taskPlan` 的 `assignTo` 缺省（没指定人时按匹配挑人）。
 *
 * 负载统计说明：`ITaskBoardStore` 无「按 owner 查」接口（只有 listByTeam），故遍历团队汇总。
 * 团队数有限（配额封顶），一次组群一次汇总可接受；P5/P6 若规模上量再补 DAO 聚合方法。
 */
import type { IEmployeeStore, ITeamStore, ITaskBoardStore, EmployeeDetail } from './domain/index.ts'
import { pickEmployees, policyOf, excludedByTags, type MatchCandidate, type MatchScore, type PickOptions } from './matching.js'

/** 依赖（模块 apply 时注入现成单例，不新开库）。 */
export interface EmployeeMatcherDeps {
    employees: IEmployeeStore
    teams: ITeamStore
    taskBoard: ITaskBoardStore
}

/** 汇总「每个员工的在办任务数」（pending + in_progress）。库不可读 → 空 map（降级：负载项取满分）。 */
export async function countActiveTasks(deps: EmployeeMatcherDeps): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    try {
        const teams = await deps.teams.list()
        for (const t of teams) {
            const tasks = await deps.taskBoard.listByTeam(t.id)
            for (const task of tasks) {
                if (task.status === 'completed' || task.ownerId === null) continue
                counts.set(task.ownerId, (counts.get(task.ownerId) ?? 0) + 1)
            }
        }
    } catch {
        return new Map<string, number>()
    }
    return counts
}

/** 把员工行转成匹配候选（负载从 counts 取，缺省 0）。 */
export function toCandidate(emp: EmployeeDetail, activeTasks: number): MatchCandidate {
    return {
        id: emp.id,
        name: emp.name,
        capabilityTags: emp.capabilityTags ?? [],
        role: emp.role,
        persona: emp.persona,
        activeTasks,
        // P6 前无成功率统计 → null（matching 内取中性 0.5，不惩罚无历史员工）。
        successRate: null,
    }
}

/** 全库在职员工候选池（调用方按需再 exclude）。 */
export async function buildCandidatePool(deps: EmployeeMatcherDeps): Promise<MatchCandidate[]> {
    const all = await deps.employees.list()
    const counts = await countActiveTasks(deps)
    return all.filter((e) => e.status === 'active').map((e) => toCandidate(e, counts.get(e.id) ?? 0))
}

/**
 * 团队内挑人（taskPlan 的 `assignTo` 缺省时用 —— M3 消费点②）。
 *
 * 池 = 该团队的在职员工成员；团队无在职成员（空团队/刚建）→ **降级为全库在职员工**
 * （否则「建了团队还没拉人」的场景永远派不出任务，等于功能哑火）。
 */
export async function matchTeamMemberForGoal(
    deps: EmployeeMatcherDeps,
    goal: string,
    teamId: string,
    routingPolicy?: Record<string, unknown> | null,
): Promise<MatchScore | undefined> {
    const team = await deps.teams.get(teamId).catch(() => undefined)
    const memberIds = new Set(
        (team?.members ?? []).filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
    )
    const all = await buildCandidatePool(deps)
    const inTeam = all.filter((c) => memberIds.has(c.id))
    const policy = policyOf(routingPolicy)
    const pool = (inTeam.length > 0 ? inTeam : all).filter((c) => !excludedByTags(c, policy.excludeTags))
    const picked = pickEmployees(goal, pool, { strategy: policy.strategy, maxMembers: 1 })
    return picked[0]
}

/**
 * 按目标挑人（策略来自 `Team.routingPolicy` —— M3 死字段首次被消费）。
 *
 * @param goal 目标文本
 * @param opts 覆写项（maxMembers / excludeIds / strategy 显式指定时优先于 policy）
 * @param routingPolicy 团队策略（可空 → 默认 capability-match / 3 人）
 */
export async function matchEmployeesForGoal(
    deps: EmployeeMatcherDeps,
    goal: string,
    opts: PickOptions = {},
    routingPolicy?: Record<string, unknown> | null,
): Promise<MatchScore[]> {
    const policy = policyOf(routingPolicy)
    const excludeTags = policy.excludeTags
    const pool = (await buildCandidatePool(deps)).filter((c) => !excludedByTags(c, excludeTags))
    return pickEmployees(goal, pool, {
        strategy: opts.strategy ?? policy.strategy,
        maxMembers: opts.maxMembers ?? policy.maxMembers,
        excludeIds: opts.excludeIds,
        cursor: opts.cursor,
    })
}

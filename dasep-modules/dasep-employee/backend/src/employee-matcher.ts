/**
 * 选型匹配服务（P4/S32）—— 把「纯打分」（matching.ts）+「DAO 取数」合成一个可复用入口。
 *
 * 消费点三处（消 M3 死字段）：
 *  ① S33 `team_form` 工具（Lead 自主组群拉人）；
 *  ② Lead 意图消费者指派（`routingPolicy` 生效）；
 *  ③ `taskPlan` 的 `assignTo` 缺省（没指定人时按匹配挑人）。
 *
 * 打分权重/负载基准：模块设置 `employeeModule.match`（config.yml，代码默认在
 * `domain/employee-settings.ts`）——每次调用现读，设置页改完即生效。
 *
 * 负载统计说明：`ITaskBoardStore` 无「按 owner 查」接口（只有 listByTeam），故遍历团队汇总。
 * 团队数有限（配额封顶），一次组群一次汇总可接受；P5/P6 若规模上量再补 DAO 聚合方法。
 */
import type { IEmployeeStore, ITeamStore, ITaskBoardStore, EmployeeDetail } from './domain/index.ts'
import { pickEmployees, policyOf, excludedByTags, NEUTRAL_SUCCESS_RATE, type MatchCandidate, type MatchScore, type PickOptions } from './matching.js'
import type { RankFn } from './domain/ticket-assessor.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { getDefaultLogger } from '@dasep-ai/common'

/** 运行时日志（匹配服务）：落 .dasep，便于排查「谁接收了任务」。 */
const log = () => getDefaultLogger('dasep-employee.matcher')
/** 日志定位常量（与 logCatch 同口径）。 */
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-matcher.ts' }

/** 依赖（模块 apply 时注入现成单例，不新开库）。 */
export interface EmployeeMatcherDeps {
    employees: IEmployeeStore
    teams: ITeamStore
    taskBoard: ITaskBoardStore
}

/** 从模块设置取打分覆盖项（权重 + 负载满分基准），传给纯打分函数。 */
function matchOverrides(): Pick<PickOptions, 'weights' | 'loadFull'> {
    const m = getEmployeeModuleSettings().match
    return {
        weights: { tags: m.weightTags, keyword: m.weightKeyword, load: m.weightLoad, success: m.weightSuccess },
        loadFull: m.loadFull,
    }
}

/**
 * 工单判定层用的打分函数（第 5 步装配时注入）。
 *
 * 单独导出而不是让接线方自己传 `pickEmployees`：那样**一定会漏**模块设置里的权重 ——
 * 漏了不报错，只是设置页调权重完全无效（最难查的一类 bug）。
 */
export const matchRank: RankFn = (goal, pool, limit) =>
    pickEmployees(goal, pool, { maxMembers: limit, ...matchOverrides() })

/**
 * 「毫无命中」时的分数基线（工单判定的门槛 = 基线 + 增益）。
 *
 * 打分模型里，一个完全不对口的空闲员工也有 `load×1 + success×0.5` 分。门槛若写死成常数，
 * 改权重后就失真（调高 load 会让无关的人凭空过线）。所以门槛必须跟着权重复算，
 * 而这个基线只能在「知道当前权重」的地方算 —— 就是这里。
 */
export function matchBaseline(): number {
    const m = getEmployeeModuleSettings().match
    return m.weightLoad + m.weightSuccess * NEUTRAL_SUCCESS_RATE
}

/** 汇总「每个员工的在办任务数」（pending + in_progress）。库不可读 → 空 map（降级：负载项取满分）。 */export async function countActiveTasks(deps: EmployeeMatcherDeps): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    try {
        const teams = await deps.teams.list()
        for (const t of teams) {
            const tasks = await deps.taskBoard.listByTeam(t.id)
            for (const task of tasks) {
                // 2026-11-07：只数在飞（pending/in_progress）。completed / cancelled /
                // dead_letter 都是终态，且 cancel 不清 ownerId —— 只判 completed 会把叫停的活
                // 永久算进这个人的负载，派活越来越躲着他。
                if ((task.status !== 'pending' && task.status !== 'in_progress') || task.ownerId === null) continue
                counts.set(task.ownerId, (counts.get(task.ownerId) ?? 0) + 1)
            }
        }
    } catch (err) {
        // 库不可读 → 降级为负载项全满（空 map），记 warn 监控数据面异常。
        log().warn('负载统计失败（降级：负载项取满分）', {
            where: `${WHERE.file}#countActiveTasks()`,
            fields: { error: err instanceof Error ? err.message : String(err) },
        })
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
    const team = await deps.teams.get(teamId).catch((err) => {
        log().warn('matchTeamMemberForGoal 团队查询失败（降级为全库候选）', {
            where: `${WHERE.file}#matchTeamMemberForGoal()`,
            fields: { teamId, error: err instanceof Error ? err.message : String(err) },
        })
        return undefined
    })
    const memberIds = new Set(
        (team?.members ?? []).filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
    )
    const all = await buildCandidatePool(deps)
    const inTeam = all.filter((c) => memberIds.has(c.id))
    const policy = policyOf(routingPolicy)
    const pool = (inTeam.length > 0 ? inTeam : all).filter((c) => !excludedByTags(c, policy.excludeTags))
    const picked = pickEmployees(goal, pool, { strategy: policy.strategy, maxMembers: 1, ...matchOverrides() })
    const pick = picked[0]
    // 关键节点：谁接收（团队内挑人结果）—— 带池规模与分数，排查「派给了谁 / 为什么没人」。
    log().info('团队目标匹配到员工', {
        where: 'dasep-employee/employee-matcher#matchTeamMemberForGoal',
        fields: {
            teamId,
            goal: goal.slice(0, 120),
            poolSize: pool.length,
            inTeamSize: inTeam.length,
            pickedId: pick?.id ?? null,
            pickedName: pick?.name ?? null,
            score: pick?.score ?? null,
            strategy: policy.strategy,
        },
    })
    return pick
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
    const picks = pickEmployees(goal, pool, {
        strategy: opts.strategy ?? policy.strategy,
        maxMembers: opts.maxMembers ?? policy.maxMembers,
        excludeIds: opts.excludeIds,
        cursor: opts.cursor,
        // 显式传入的权重优先（调用方覆写），否则用模块设置。
        weights: opts.weights ?? matchOverrides().weights,
        loadFull: opts.loadFull ?? matchOverrides().loadFull,
    })
    if (picks.length === 0) {
        // 风险点：目标没匹配到任何候选 → 无接收人（消息可能被当普通文本）。
        log().warn('目标未匹配到任何候选员工（无接收人）', {
            where: `${WHERE.file}#matchEmployeesForGoal()`,
            fields: { goal: goal.slice(0, 120), poolSize: pool.length, strategy: opts.strategy ?? policy.strategy },
        })
        return picks
    }
    log().info('目标匹配候选员工（Top-N）', {
        where: 'dasep-employee/employee-matcher#matchEmployeesForGoal',
        fields: {
            goal: goal.slice(0, 120),
            poolSize: pool.length,
            count: picks.length,
            top: picks[0]?.name ?? null,
            strategy: opts.strategy ?? policy.strategy,
        },
    })
    return picks
}

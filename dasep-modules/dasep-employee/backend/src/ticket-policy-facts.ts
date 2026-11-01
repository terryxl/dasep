/**
 * 工单 Policy 的事实装配 —— 把「异步读库」与「同步判定」分开的那一半。
 *
 * 上游 `Policy` 是同步的（引擎在同步工作单元里调 `gate` / `revalidate`），
 * 而 DASEP 的员工、团队都是异步 DAO。这里负责 `await` 把事实读齐，
 * 产出 `TicketPolicyFacts` 快照；判定交给 `domain/ticket-policy.ts#buildTicketPolicy`（纯函数）。
 *
 * ## 为什么快照而不是「策略直连 DB」
 *
 * Mandate 记的是**接受那一刻**的策略（带 policyVersion）。如果 `gate` 每次都现读库，
 * 那就变成「策略随时漂移」，等于 DASEP 现在的 `permission-matrix.json` 热读问题
 * （原型明确拒绝这种做法：改了不撤回，把变更**投递**给对应派工）。快照 + 版本号
 * 让「当时凭什么接」可追溯，改策略走 `engine.policyChanged(from, to)` 显式投递。
 *
 * ## 归属约束
 *
 * 本文件属于数字员工模块私有实现（`dasep-modules/dasep-employee`），
 * 主程序（工作台 / 新建任务 / 普通对话）不引用它，也不受影响。
 */
import {
    DEFAULT_TICKET_ADMISSION,
    DEFAULT_TICKET_EVAL_TIMEOUT_MS,
    asAcceptMode,
    narrowestAcceptMode,
    type TicketAdmissionRow,
    type TicketMembership,
    type TicketPolicyFacts,
} from './domain/ticket-policy.ts'
import type { EmployeeModuleSettings, IEmployeeStore, ITeamStore } from './domain/index.ts'

/** 装配所需的读依赖（只取用到的方寸，便于测试替身）。 */
export interface TicketPolicyDeps {
    employees: Pick<IEmployeeStore, 'get'>
    teams?: Pick<ITeamStore, 'get'>
    /** 模块设置（调用方传 `getEmployeeModuleSettings()`；测试里直接传对象）。 */
    settings: EmployeeModuleSettings
}

/** 要判定「谁能起活」的对象：哪个员工、哪个团队上下文、哪个来源。 */
export interface TicketPolicyTarget {
    employeeId: string
    /** 团队 id（群聊/团队任务有；单聊无）。 */
    teamId?: string
    /** 来源 key（`im` / `webhook:mes` / `ui`）。 */
    source: string
    /**
     * 名单内真人。不传 → 取该团队里的真人成员（`memberType === 'human'` 的 userId）。
     * 单聊/前端建单这类没有团队成员的场景由调用方直接给（例如只放本机主人）。
     */
    listedHumans?: readonly string[]
    /** 名单内机器人 / 系统来源 id（如 MES 推送账号）。不传 → 空（第三方一律按名单外处理）。 */
    listedBots?: readonly string[]
}

/**
 * 读齐事实，产出策略快照。员工不存在 / 已删除 → `undefined`（调用方按「不可接」处理）。
 *
 * 三处取值的口径：
 * - **接单模式取最窄**：员工覆盖（`ticket.byEmployee[id]`）∩ 团队（`routingPolicy.acceptMode`）∩ 模块默认，
 *   与沙箱档「团队只收窄」同一条规矩 —— 团队不能比员工更放权。
 * - **准入表**：内置默认（`DEFAULT_TICKET_ADMISSION`）打底，设置里的同键整行覆盖。
 * - **在岗**：`status === 'active'` 且未停用（`disabledAt === null`）。停用只禁言，但**不再起新活**。
 */
export async function loadTicketPolicyFacts(
    deps: TicketPolicyDeps,
    target: TicketPolicyTarget,
): Promise<TicketPolicyFacts | undefined> {
    const employee = await deps.employees.get(target.employeeId)
    if (employee === undefined) return undefined

    const team =
        target.teamId !== undefined && deps.teams !== undefined ? await deps.teams.get(target.teamId) : undefined

    const ticket = deps.settings.ticket
    const teamMode = asAcceptMode(team?.routingPolicy?.['acceptMode'])
    const employeeMode = asAcceptMode(ticket.byEmployee[target.employeeId])

    const humans =
        target.listedHumans ??
        (team?.members ?? [])
            .filter((member) => member.memberType === 'human' && member.userId !== null)
            .map((member) => member.userId as string)

    const membership: Record<string, TicketMembership> = {
        [target.source]: { humans: [...humans], bots: [...(target.listedBots ?? [])] },
    }

    return {
        paused: ticket.paused,
        // 顺序：员工 → 团队 → 模块默认；`undefined` 不参与比较。
        acceptMode: narrowestAcceptMode([employeeMode, teamMode, ticket.acceptMode]),
        enabledRules: ticket.enabledRules,
        evalTimeoutMs: ticket.evalTimeoutSeconds * 1000 || DEFAULT_TICKET_EVAL_TIMEOUT_MS,
        employee: {
            id: employee.id,
            name: employee.name,
            active: employee.status === 'active' && employee.disabledAt === null,
        },
        sources: mergeAdmissionRows(ticket.sources),
        membership,
    }
}

/**
 * 内置默认准入表 + 设置覆盖（同键整行替换，不做逐格合并）。
 *
 * 整行替换而不是逐格合并：准入行是「这个来源的安全姿态」，半新半旧的行最难推理；
 * 要改就整行写清。缺行的来源仍然不接（`resolveAdmissionRow` 的家族回退也找不到）。
 */
function mergeAdmissionRows(
    overrides: Readonly<Record<string, TicketAdmissionRow>>,
): Readonly<Record<string, TicketAdmissionRow>> {
    return { ...DEFAULT_TICKET_ADMISSION, ...overrides }
}

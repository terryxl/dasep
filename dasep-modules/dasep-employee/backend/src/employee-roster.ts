/**
 * 群聊花名册（O1，2026-11-09）—— **唯一实现**。
 *
 * 背景：`teamChatSend`（发送时解析 @）、`teamChatRoute`（发送前预演）、`index.ts` 的
 * Lead 意图消费者（管家回复里解析 @）各自写了一份「团队成员 ∪ 全库在职」的构建逻辑，
 * 且都是**逐成员 `employeeStore.get()`**（每次 3 条 SQL：主行 + skills + caps）。
 * 20 人团队 = 单条群消息 60+ 次查询；三份实现还各自漂移（Route 那份连「∪ 全库」都没做，
 * 于是预演结果和实际派发可能不一致）。
 *
 * 现在统一走这里：`employeeStore.list()` 一次批量取（1 条主表 + 2 条关联查询），
 * 再按 id 建索引；批量读失败时退回逐成员读（保证聊天室仍能识别成员，不因名单读失败而瘫痪）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import type { EmployeeDetail, IEmployeeStore, TeamDetail } from './domain/index.ts'

const log = () => getDefaultLogger('dasep-employee')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-roster.ts' }

/** 花名册条目（parseMentions / resolveL0 消费的最小字段集）。 */
export interface RosterEntry {
    name: string
    nickname?: string | null
    id: string
    role?: string | null
}

/** 花名册范围（`employeeModule.assign.intentRosterMode`）：team-only=仅本团队；team-and-all=团队 ∪ 全库在职。 */
export type RosterMode = 'team-only' | 'team-and-all'

/**
 * 构建团队花名册（团队成员 ∪ 全库在职员工，按 mode 决定是否扩池）。
 *
 * 规则（与历史行为保持一致）：
 *  - 只收 `status === 'active'` 的员工（停用 = 禁言，也不该被 @ 到）；
 *  - 成员优先、按成员顺序；扩池部分按 `list()` 的 `ORDER BY name`；
 *  - 同一员工只出现一次（按 id 去重）。
 */
export async function buildTeamRoster(deps: {
    team: TeamDetail | undefined
    employeeStore: IEmployeeStore
    mode: RosterMode
}): Promise<RosterEntry[]> {
    const roster: RosterEntry[] = []
    const seen = new Set<string>()

    // 一次批量取全库；失败时 all 为空，下面按成员逐条回退。
    let all: EmployeeDetail[] = []
    try {
        all = await deps.employeeStore.list()
    } catch (err) {
        log().warn('花名册批量读取失败，退回逐成员读取（不阻断会话）', { where: `${WHERE.file}#buildTeamRoster`, fields: { error: String(err) } })
    }
    const byId = new Map(all.map((emp) => [emp.id, emp]))

    const push = (emp: EmployeeDetail): void => {
        if (emp.status !== 'active' || seen.has(emp.id)) return
        seen.add(emp.id)
        roster.push({ name: emp.name, nickname: emp.nickname, id: emp.id, role: emp.role })
    }

    if (deps.team !== undefined) {
        for (const member of deps.team.members) {
            if (member.memberType !== 'employee' || member.employeeId === null) continue
            const cached = byId.get(member.employeeId)
            if (cached !== undefined) {
                push(cached)
                continue
            }
            // 批量列表里没有（批量失败 / 成员刚被删）→ 单条读，语义与旧实现一致。
            try {
                const emp = await deps.employeeStore.get(member.employeeId)
                if (emp !== undefined) push(emp)
            } catch (err) {
                log().warn('花名册成员读取失败（跳过该成员）', { where: `${WHERE.file}#buildTeamRoster`, fields: { employeeId: member.employeeId, error: String(err) } })
            }
        }
    }

    if (deps.mode === 'team-and-all') {
        for (const emp of all) push(emp)
    }

    return roster
}

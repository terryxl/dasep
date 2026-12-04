/**
 * 团队 roster 投影纯函数（S9）—— 输入团队/成员/员工/名字占用 → 投影结构（无 IO，可单测）。
 *
 * 语义对齐 DSH agent-team roster：Lead（管家员工）/ teammate（员工成员）/ human（真人成员），
 * 名字永久不复用（dasep_roster_name 占用表由 DAO 维护，这里只投影）。
 *
 * 数据来源由调用方给（dasep-employee 模块 RPC 读库组装 / 测试直接构造）；能力插件不直连 storage
 * （context.types 纪律：插件禁止自己 new 文件句柄或直连 dasep-storage）。
 */
import type { TeamDetail, EmployeeDetail } from './types.ts'

/** roster 成员投影（employee → name 解析；human → userId 原样）。 */
export interface RosterMember {
    kind: 'employee' | 'human'
    /** employee 成员 = employeeId；human 成员 = userId */
    id: string
    name: string
    role: string | null
}

/** 团队 roster 投影。 */
export interface RosterTeam {
    id: string
    name: string
    /** 团队头像 id（前端头像目录键；null=未设置 → 前端按名字哈希取群头像渲染）。 */
    avatar: string | null
    lead: RosterMember | null
    members: RosterMember[]
    /** 成员数（不含 lead；lead 同时是成员时计一次，按成员表为准） */
    memberCount: number
}

/** 名字占用投影（删除过的主体，原名不可重建）。 */
export interface RosterNameClaim {
    kind: 'employee' | 'team'
    name: string
    id: string
}

/** 完整 roster 投影（团队 + 名字占用）。 */
export interface RosterProjection {
    teams: RosterTeam[]
    nameClaims: RosterNameClaim[]
}

/** 员工 id → 姓名 索引（投影用；员工已删 → 名退化为 id）。 */
export function projectRoster(
    teams: readonly TeamDetail[],
    employees: readonly EmployeeDetail[],
    nameClaims: readonly RosterNameClaim[],
): RosterProjection {
    const names = new Map(employees.map((e) => [e.id, e.name]))
    // 停用员工不进 roster 投影：成员选择 / @ / 派单都只看得见在职员工。
    const activeIds = new Set(employees.filter((e) => e.status === 'active').map((e) => e.id))

    const toMember = (t: { memberType: 'employee' | 'human'; employeeId: string | null; userId: string | null; teamRole: string | null }): RosterMember | undefined => {
        if (t.memberType === 'employee') {
            if (t.employeeId === null || !activeIds.has(t.employeeId)) return undefined
            return { kind: 'employee', id: t.employeeId, name: names.get(t.employeeId) ?? t.employeeId, role: t.teamRole }
        }
        if (t.userId === null) return undefined
        return { kind: 'human', id: t.userId, name: t.userId, role: t.teamRole }
    }

    const teamsOut = teams.map((team) => {
        const members = team.members.map(toMember).filter((m): m is RosterMember => m !== undefined)
        let lead: RosterMember | null = null
        if (team.leadEmployeeId !== null && activeIds.has(team.leadEmployeeId)) {
            lead = { kind: 'employee', id: team.leadEmployeeId, name: names.get(team.leadEmployeeId) ?? team.leadEmployeeId, role: null }
        }
        return {
            id: team.id,
            name: team.name,
            avatar: team.avatar,
            lead,
            members,
            memberCount: members.length,
        }
    })

    return { teams: teamsOut, nameClaims: [...nameClaims] }
}

/**
 * 员工运行中轮次登记（进程内，重启即清）—— 「执行中追加」的送达依据。
 *
 * ## 为什么需要
 *
 * 团队群聊「执行中追加」（真人给正在执行的 Lead / 员工补一条话）需要两件事：
 *  1. **前端要知道谁在执行**（拦截输入框、挂追加草稿条）→ `teamChatRunning` 查询；
 *  2. **后端要把补充投进"正在执行的那个会话"** → `teamChatFollowup` 按
 *     `(teamId, employeeId)` 找到运行中的 DSH 会话，`session/prompt mode:'queue'`
 *     追加进 inbox（当前轮结束后自动作为下一轮处理；若其实已空闲，等同普通下一条）。
 *
 * ## 登记时机（写入点唯一：mailbox 投喂成功）
 *
 * 员工"开始执行"统一发生在 mailbox 投喂成功那一刻（`sendChat` / `sendTaskChat`
 * 内部是幂等 open + steer 投喂，steer 即开轮）：
 *  - `dispatchTask` 成功 → 记 `(task.teamId, 收件员工, 任务会话)`；
 *  - `notifyTaskIntent` 成功 → 记 `(teamId, Lead, 主线会话)`。
 * 群聊 @ / Lead 意图 / task_assign 等所有派活路径都汇到这两个函数，一处登记全覆盖。
 *
 * ## 时效（TTL 而非精确 turn/end）
 *
 * 本模块拿不到 DSH 的 turn/end 事件，用 **10 分钟 TTL** 近似"运行中"：
 *  - 过期即视为空闲，查询不再返回；
 *  - 即使登记过期但会话实际还在跑（长任务），`mode:'queue'` 投喂依然正确 ——
 *    queue 语义下 DSH 自己决定"排队等当前轮结束"还是"立即开轮"，两个方向都不丢消息。
 *  - `clear` 供叫停/完成路径显式摘除（sessionId 匹配才摘，防误清新一轮）。
 */

import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.state')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-running-turns.ts' }

/** 一条运行中轮次登记。 */
export interface EmployeeRunningTurn {
    /** 所属团队（单聊等无团队上下文时为 ''）。 */
    readonly teamId: string
    /** 正在执行的员工。 */
    readonly employeeId: string
    /** 正在跑的 DSH 会话。 */
    readonly sessionId: string
    /** 最近一次投喂时刻（毫秒；markRunning 刷新）。 */
    startedAt: number
}

/** 运行中轮次登记表（mailbox 写、RPC 读）。 */
export interface EmployeeRunningTurnRegistry {
    /** 记录/刷新一条运行中轮次（同一员工以最近一次投喂为准）。 */
    markRunning(input: { teamId: string | null | undefined; employeeId: string; sessionId: string }): void
    /** 摘除一条（sessionId 匹配才摘；供叫停/完成路径显式清理）。 */
    clear(employeeId: string, sessionId: string): void
    /**
     * P1-4：摘除该员工的**全部**登记（不管会话）。
     * 停用员工时用——人已被禁言，不该再对外显示「执行中」，也不该让「执行中追加」投进他的会话。
     * 不打断正在跑的那一轮（graceful：让它自然收尾），只是摘掉登记。
     */
    clearByEmployee(employeeId: string): void
    /** 某团队当前运行中的员工（TTL 内）。 */
    listByTeam(teamId: string): EmployeeRunningTurn[]
    /**
     * 查某员工在（团队内）运行中的轮次。
     * @param teamId 团队 id；传 null = 不限团队（单聊追加场景用）。
     */
    find(teamId: string | null, employeeId: string): EmployeeRunningTurn | undefined
}

/** 运行中判定的存活时长：超过即视为空闲（queue 投喂语义保证即使误判也不丢消息）。 */
export const RUNNING_TURN_TTL_MS = 10 * 60 * 1000

/**
 * 进程内唯一登记表（globalThis + Symbol.for 共享）。
 *
 * 为什么不是「谁创建谁持有」：登记在 index.ts（RPC 侧）创建、投喂（mailbox）侧写入，
 * 而**清账**发生在另一个插件实例（employee-assembly 的 session/event 终态监听）。
 * 装配走源码、RPC 走产物 → 模块级单例会分裂成两份，一边清、一边还在查，等于没清。
 * 与 `registerDistillLlm` 同一套跨实例做法。
 */
const SINGLETON_KEY = Symbol.for('dasep-employee.runningTurns')

/** 取进程内的运行中轮次登记表（首次调用即创建）。 */
export function getEmployeeRunningTurns(): EmployeeRunningTurnRegistry {
    const g = globalThis as Record<symbol, unknown>
    const cur = g[SINGLETON_KEY]
    if (cur !== undefined) return cur as EmployeeRunningTurnRegistry
    const created = createEmployeeRunningTurnRegistry()
    g[SINGLETON_KEY] = created
    return created
}

export function createEmployeeRunningTurnRegistry(): EmployeeRunningTurnRegistry {
    // 员工 → 最近一次运行中的轮次。一个员工可能同时有主线 + 多条任务会话，
    // 但「正在执行的那个」以最近一次 mailbox 投喂为准（后投的把先投的覆盖掉）。
    const byEmployee = new Map<string, EmployeeRunningTurn>()

    const alive = (t: EmployeeRunningTurn, now: number): boolean => now - t.startedAt < RUNNING_TURN_TTL_MS

    return {
        markRunning({ teamId, employeeId, sessionId }) {
            const prev = byEmployee.get(employeeId)
            const now = Date.now()
            // 同会话重复投喂（如恢复重投）：只刷新时刻；换会话：整条替换。
            if (prev !== undefined && prev.sessionId === sessionId) {
                prev.startedAt = now
                log().info('运行中轮次已刷新（同会话重复投喂）', {
                    where: `${WHERE.file}#markRunning()`,
                    employeeId,
                    sessionId,
                    teamId: typeof teamId === 'string' ? teamId : '',
                })
                return
            }
            byEmployee.set(employeeId, { teamId: typeof teamId === 'string' ? teamId : '', employeeId, sessionId, startedAt: now })
            log().info('运行中轮次已登记', {
                where: `${WHERE.file}#markRunning()`,
                employeeId,
                sessionId,
                teamId: typeof teamId === 'string' ? teamId : '',
            })
        },

        clear(employeeId, sessionId) {
            const cur = byEmployee.get(employeeId)
            if (cur !== undefined && cur.sessionId === sessionId) {
                byEmployee.delete(employeeId)
                log().info('运行中轮次已摘除', {
                    where: `${WHERE.file}#clear()`,
                    employeeId,
                    sessionId,
                })
            }
        },

        clearByEmployee(employeeId) {
            byEmployee.delete(employeeId)
            log().info('员工全部运行中轮次已摘除（停用/清退）', {
                where: `${WHERE.file}#clearByEmployee()`,
                employeeId,
            })
        },

        listByTeam(teamId) {
            const now = Date.now()
            const out: EmployeeRunningTurn[] = []
            for (const t of byEmployee.values()) {
                if (t.teamId === teamId && alive(t, now)) out.push(t)
            }
            return out
        },

        find(teamId, employeeId) {
            const t = byEmployee.get(employeeId)
            if (t === undefined || !alive(t, Date.now())) return undefined
            if (teamId !== null && t.teamId !== teamId) return undefined
            return t
        },
    }
}

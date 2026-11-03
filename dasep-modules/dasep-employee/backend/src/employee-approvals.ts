/**
 * 员工会话「授权问答」聚合层（2026-10-29）—— 把裸 ask 变成**人/Lead 能决策的一条**。
 *
 * ## 为什么需要这一层
 *
 * 员工跑在**无 UI 的任务会话**里：工具被 skill-guard 拦下 → `approval/request` 挂起 →
 * 进程内 `approval-store` 里躺一条只有 `{sessionId, toolName, reason}` 的记录。
 * 这条记录此前只有两个可能的结局：
 *   ① 聊天窗的授权条——但员工会话没有聊天窗，谁也看不到；
 *   ② 120s 超时 → 静默按「拒绝」处理 → 员工的任务无故失败，Lead 与真人都不知道为什么。
 *
 * 本模块补的是**归属**：`sessionId → 员工 → 团队/任务`，让任务板（人）和 Lead（工具）都能
 * 看到「谁卡在什么操作上、多久之前、因为什么」，并且能做出决定。
 *
 * ## 谁能批（策略）
 *
 * | 决策者 | 范围 | 理由 |
 * |---|---|---|
 * | 真人（任务板） | 全部 | 人是最终授权者；高危项 UI 标红提示，但不拦人 |
 * | Lead（`approval_decide` 工具） | 仅 `autoDecidable` | 只代批「沙箱内改文件」这类低危项；越界提权 / 命令 / 网络类必须上抛真人 |
 *
 * `autoDecidable` 的判定**不看 reason 文案**（模型写的自然语言不可靠），只看两个结构化字段：
 * `escalation`（是否沙箱提权）与 `toolName`（是否是文件写类工具）。
 *
 * ## 超时
 *
 * 员工会话全部登记为「无 UI 会话」（`markHeadlessSession`），ask 存活 30 分钟而不是 120s
 * ——否则任务板还没来得及轮询到就已经被拒了。超时语义仍是 fail-closed。
 */
import { type EmployeeChatKind, type IEmployeeSessionStore, type IEmployeeStore, type ITaskBoardStore, type ITeamStore, type TeamTask } from './domain/index.ts'
import { type ApprovalAskView, getDefaultLogger, listPendingApprovals, logCatch, respondApproval } from '@dasep-ai/common'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'

const log = () => getDefaultLogger()
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-approvals.ts' }

/**
 * A6：无真实身份的占位 userId。
 *
 * `callerUserId(args)` 在宿主没传 `userId` 时给 `user:local`；员工 RPC 内部把本机用户映射成
 * `user:0000...0001`（LOCAL_HUMAN_USER_ID），系统回执是 `user:0000...0000`。
 * 这三种都不是"某个人"，不能拿去做团队归属判定（A1 接入真实身份后才谈得上校验）。
 */
const PLACEHOLDER_USER_IDS = new Set([
    'user:local',
    'local',
    'user:00000000-0000-4000-8000-000000000000',
    'user:00000000-0000-4000-8000-000000000001',
])

function isPlaceholderIdentity(userId: string): boolean {
    return PLACEHOLDER_USER_IDS.has(userId)
}

/**
 * 可以「代批」的低危工具：只在沙箱内改文件。
 *
 * 刻意**不含** shell（pwsh/bash/exec）、web 类、以及任何 MCP 副作用工具 —— 那些要么能
 * 把影响带出工作区，要么不可逆，必须真人点头。
 */
const LOW_RISK_WRITE_TOOLS: ReadonlySet<string> = new Set([
    'write',
    'edit',
    'str_replace_editor',
    'notebook_edit',
    'apply_patch',
    'multi_edit',
])

/**
 * 决策者身份。
 * `employee` 分支只用于 Lead 工具（普通员工没有该工具，可见性由装配层按 kind 摘除）。
 */
export type ApprovalDecider =
    | { kind: 'human'; userId?: string }
    | { kind: 'employee'; employeeId: string; employeeName: string }

/** 一条员工授权请求（任务板 / Lead 工具 / RPC 共用这一种形状）。 */
export interface EmployeeApprovalItem {
    /** 授权请求 id（决策时回传）。 */
    id: string
    /** DSH 会话 id。 */
    sessionId: string
    /** 归属员工（会话映射不到 = null，例如宿主自身会话）。 */
    employeeId: string | null
    employeeName: string | null
    /** 归属团队（任务会话取任务的 teamId；其余取员工所属的唯一团队，多团队时 null）。 */
    teamId: string | null
    teamName: string | null
    /** 会话维度：chat 单聊 / test 试聊 / team 团队上下文 / task 任务会话。 */
    chatKind: EmployeeChatKind | null
    /** 任务 id（仅 chatKind='task'）。 */
    taskId: string | null
    taskTitle: string | null
    /** 被拦工具名。 */
    toolName: string
    /** 模型/守卫给出的原因（自然语言，仅供展示，**不参与策略判断**）。 */
    reason: string
    askedAt: number
    /** 失效时刻（员工会话 = askedAt + 30min）。 */
    expiresAt: number
    /** 是否沙箱提权（越界写 / 越权操作）。 */
    escalation: boolean
    /**
     * Lead 能否代批：`!escalation && 文件写类工具`。
     * 真人在任务板不受此限（UI 只对高危项做提示）。
     */
    autoDecidable: boolean
    /** autoDecidable=false 的原因（展示给 Lead / 任务板）。 */
    blockedReason: string | null
}

/** 列表过滤：团队（任务板按选中团队）/ 员工（单聊窗口）。都给 = 两者都要满足。 */
export interface ApprovalListFilter {
    teamId?: string
    employeeId?: string
}

export type ApprovalDecideResult =
    | { ok: true; item: EmployeeApprovalItem; outcome: 'allowed-once' | 'rejected' }
    | { ok: false; error: string; reason: 'not-found' | 'forbidden' | 'session-mismatch' }

export interface EmployeeApprovalService {
    /** 列出挂起中的授权（已按归属 enrich；带过滤时无归属的 ask 不会出现）。 */
    list(filter?: ApprovalListFilter): Promise<EmployeeApprovalItem[]>
    /** 取单条（decide 内部用；找不到 = 已超时/已处理）。 */
    get(askId: string): Promise<EmployeeApprovalItem | undefined>
    /**
     * T4（2026-10-31）：主动清扫超时授权 —— 超时即 fail-closed 拒绝，并**回调通知**（审计 + 聊天室回执）。
     * 由后台巡检每 60s 调一次。没有它的时候，超时只在「有人来查列表」时才被处理：员工会话干等到
     * 数据源 30min 硬超时，人也不知道自己错过了一条授权请求。
     * @returns 本轮超时处理的条数
     */
    sweepTimeouts(): Promise<number>
    /**
     * 做决定。
     * - `not-found`：已超时 / 已回应 / id 不存在；
     * - `session-mismatch`：归属会话不符（理论上不会发生，因为 sessionId 由本层从 ask 自身取）；
     * - `forbidden`：员工（Lead）越界代批（提权 / 命令 / 网络类）。
     */
    decide(input: { askId: string; allow: boolean; by: ApprovalDecider }): Promise<ApprovalDecideResult>
}

export interface EmployeeApprovalDeps {
    sessions: IEmployeeSessionStore
    employees: IEmployeeStore
    teams: ITeamStore
    taskBoard: ITaskBoardStore
    /**
     * T4：授权超时回调（审计落库 + 聊天室回执由装配层实现，本层只管「谁超时了」）。
     * 抛异常不影响清扫（拿不到归属是常态，不能因此让整个巡检失败）。
     */
    onExpired?: (item: EmployeeApprovalItem, waitedMs: number) => void | Promise<void>
}

/** 归属信息（按会话缓存，一次 list 内复用）。 */
interface ApprovalOwner {
    sessionId: string
    employeeId: string | null
    employeeName: string | null
    teamId: string | null
    teamName: string | null
    chatKind: EmployeeChatKind | null
    taskId: string | null
    taskTitle: string | null
}

/**
 * 授权请求存活时长（ms）—— 取模块设置 `employeeModule.fault.approvalTimeoutMinutes`。
 *
 * 现读 config.yml（无缓存）：设置页改完下一个 list/decide 即按新值判定。
 * 来源侧（dasep-common 的 HEADLESS_APPROVAL_TIMEOUT_MS = 30min）给的是「无 UI 会话」的统一窗口，
 * 这里再按模块设置收紧/放宽：**超过本值时本层主动 fail-closed 拒绝**，而不是只从列表里隐藏
 * （只隐藏会让 ask 永远挂着、员工会话一直等授权直到来源超时）。
 */
function approvalTtlMs(): number {
    const minutes = getEmployeeModuleSettings().fault.approvalTimeoutMinutes
    return Math.max(1, Math.min(1440, Math.round(minutes))) * 60_000
}

/** 创建聚合服务（index.ts apply 时一次）。 */
export function createEmployeeApprovalService(deps: EmployeeApprovalDeps): EmployeeApprovalService {
    /** 会话 → 归属。查库失败一律降级成 null（宁可展示缺归属，也不能让审批列表整体挂掉）。 */
    async function ownerOf(sessionId: string): Promise<ApprovalOwner> {
        const empty: ApprovalOwner = {
            sessionId,
            employeeId: null,
            employeeName: null,
            teamId: null,
            teamName: null,
            chatKind: null,
            taskId: null,
            taskTitle: null,
        }
        try {
            const sess = await deps.sessions.getBySession(sessionId)
            if (sess === undefined) return empty
            const emp = await deps.employees.get(sess.employeeId)
            const taskId = sess.chatKind === 'task' && sess.sessionKey !== '' ? sess.sessionKey : null
            let task: TeamTask | undefined
            if (taskId !== null) {
                try {
                    task = await deps.taskBoard.get(taskId)
                } catch (err) {
                    logCatch(log(), { ...WHERE, fn: 'ownerOf' }, err, { sessionId, taskId })
                    task = undefined
                }
            }
            // 团队归属：任务会话取任务所属团队；其余取员工所属的**唯一**团队。
            // 员工在多个团队又不是任务会话 → 无法判定（null）：宁可任务板看不到，也不猜错团队。
            let teamId: string | null = task?.teamId ?? null
            if (teamId === null && emp !== undefined) {
                const all = await deps.teams.list()
                const mine = all.filter((t) => t.members.some((m) => m.memberType === 'employee' && m.employeeId === emp.id))
                if (mine.length === 1) teamId = mine[0]!.id
            }
            const teamName = teamId === null ? null : (await deps.teams.list()).find((t) => t.id === teamId)?.name ?? null
            return {
                sessionId,
                employeeId: sess.employeeId,
                employeeName: emp?.name ?? null,
                teamId,
                teamName,
                chatKind: sess.chatKind,
                taskId,
                taskTitle: task?.title ?? null,
            }
        } catch (err) {
            log().warn('授权归属解析失败（降级为无归属）', {
                where: 'dasep-employee/employee-approvals#ownerOf',
                fields: { sessionId, error: String(err) },
            })
            return empty
        }
    }

    /** 策略：只按结构化字段判定，不看自然语言原因。 */
    function policyOf(ask: ApprovalAskView): { autoDecidable: boolean; blockedReason: string | null } {
        const lowRisk = !ask.escalation && LOW_RISK_WRITE_TOOLS.has(ask.toolName)
        if (lowRisk) return { autoDecidable: true, blockedReason: null }
        return {
            autoDecidable: false,
            blockedReason: ask.escalation
                ? '沙箱提权（越界写 / 越权操作）—— 必须真人确认'
                : `非文件写类操作（${ask.toolName}）—— 必须真人确认`,
        }
    }

    /** 组装一条对外 item（列表与超时回调共用同一口径，避免两处漂移）。 */
    function toItem(ask: ApprovalAskView, owner: ApprovalOwner): EmployeeApprovalItem {
        const ttlMs = approvalTtlMs()
        return {
            id: ask.id,
            ...owner,
            toolName: ask.toolName,
            reason: ask.reason,
            askedAt: ask.askedAt,
            // 展示口径同样按模块设置：取「来源窗口」与「配置窗口」的较小值。
            expiresAt: Math.min(ask.expiresAt, ask.askedAt + ttlMs),
            escalation: ask.escalation,
            ...policyOf(ask),
        }
    }

    /**
     * T4：超时清扫 —— 超过 TTL 的挂起 ask 一律 fail-closed 拒绝，并回调通知装配层。
     *
     * 幂等性：`respondApproval` 成功后该 ask 立即从 pending 移除，所以同一 ask 不会被通知两次，
     * 重复调用 sweep 也安全。回调失败只 warn —— 通知是附加动作，不能让它反过来卡住清扫。
     */
    async function expireStaleAsks(): Promise<number> {
        const now = Date.now()
        const ttlMs = approvalTtlMs()
        let expired = 0
        for (const ask of listPendingApprovals()) {
            const waitedMs = now - ask.askedAt
            if (waitedMs <= ttlMs) continue
            const res = respondApproval(ask.id, false, ask.sessionId)
            if (!res.ok) continue
            expired += 1
            log().warn('员工授权已超时（按模块设置 fail-closed 拒绝）', {
                where: 'dasep-employee/employee-approvals#expireStaleAsks',
                fields: {
                    askId: ask.id,
                    sessionId: ask.sessionId,
                    toolName: ask.toolName,
                    waitedMinutes: Math.round(waitedMs / 60_000),
                    ttlMinutes: Math.round(ttlMs / 60_000),
                },
            })
            if (deps.onExpired === undefined) continue
            try {
                const owner = await ownerOf(ask.sessionId)
                await deps.onExpired(toItem(ask, owner), waitedMs)
            } catch (err) {
                log().warn('授权超时回调失败（不影响清扫）', {
                    where: 'dasep-employee/employee-approvals#expireStaleAsks.onExpired',
                    fields: { askId: ask.id, error: String(err) },
                })
            }
        }
        return expired
    }

    async function listAll(): Promise<EmployeeApprovalItem[]> {
        // 先结案超时的（fail-closed），再列——否则列表里会挂着「其实已经没人会批」的请求。
        await expireStaleAsks()
        const asks: readonly ApprovalAskView[] = listPendingApprovals()
        const owners = new Map<string, ApprovalOwner>()
        const out: EmployeeApprovalItem[] = []
        for (const ask of asks) {
            let owner = owners.get(ask.sessionId)
            if (owner === undefined) {
                owner = await ownerOf(ask.sessionId)
                owners.set(ask.sessionId, owner)
            }
            out.push(toItem(ask, owner))
        }
        // 等得最久的排最前。
        return out.sort((a, b) => a.askedAt - b.askedAt)
    }

    const service: EmployeeApprovalService = {
        async list(filter) {
            const all = await listAll()
            const teamId = filter?.teamId
            const employeeId = filter?.employeeId
            if (teamId === undefined && employeeId === undefined) return all
            return all.filter((item) => {
                if (employeeId !== undefined && item.employeeId !== employeeId) return false
                if (teamId !== undefined && item.teamId !== teamId) return false
                return true
            })
        },

        async get(askId) {
            return (await listAll()).find((item) => item.id === askId)
        },

        async sweepTimeouts() {
            return expireStaleAsks()
        },

        async decide({ askId, allow, by }) {
            const item = await service.get(askId)
            if (item === undefined) {
                return { ok: false, reason: 'not-found', error: '该授权请求已失效（已超时、已处理，或 id 不存在）。' }
            }
            // Lead 代批总开关（模块设置 employeeModule.fault.leadProxyEnabled）：关闭后
            // 一律等真人——策略现读 config.yml，设置页改完即生效（无需重启）。
            const leadProxyEnabled = getEmployeeModuleSettings().fault.leadProxyEnabled
            if (by.kind === 'employee' && (!item.autoDecidable || !leadProxyEnabled)) {
                if (!item.autoDecidable) {
                    // 安全留痕：Lead 越界代批高危项（提权/命令/网络类）被拒，带请求与所属任务上下文。
                    log().warn('员工授权代批被拒（Lead 越界）', {
                        where: 'dasep-employee/employee-approvals#decide',
                        fields: {
                            askId,
                            byEmployeeId: by.employeeId,
                            byEmployeeName: by.employeeName,
                            toolName: item.toolName,
                            escalation: item.escalation,
                            employeeId: item.employeeId,
                            taskId: item.taskId,
                            blockedReason: item.blockedReason,
                        },
                    })
                } else {
                    log().info('员工授权代批被拒（Lead 代批开关已关闭）', {
                        where: 'dasep-employee/employee-approvals#decide',
                        fields: { askId, byEmployeeId: by.employeeId, toolName: item.toolName, taskId: item.taskId },
                    })
                }
                return {
                    ok: false,
                    reason: 'forbidden',
                    error: !item.autoDecidable
                        ? `这条请求不能由你代批：${item.blockedReason ?? '超出代批范围'}。请在团队聊天室说明情况，交给真人在任务板处理。`
                        : '管理员已关闭「Lead 代批」，该请求需真人在任务板确认。',
                }
            }
            // 代批身份约束（与下方 A6 对等）：员工代批必须是该请求所属团队的协调者（Lead），
            // 且不能审批自己的授权请求 —— 堵住「任意 Lead 跨团队代批」「员工自批」两条越权路径。
            if (by.kind === 'employee') {
                if (by.employeeId === item.employeeId) {
                    log().warn('员工授权代批被拒（不能审批自己的请求）', {
                        where: 'dasep-employee/employee-approvals#decide',
                        fields: { askId, byEmployeeId: by.employeeId, taskId: item.taskId, toolName: item.toolName },
                    })
                    return { ok: false, reason: 'forbidden', error: '你不能审批自己的授权请求。' }
                }
                if (item.teamId !== null) {
                    const team = await deps.teams.get(item.teamId)
                    if (team !== undefined && team.leadEmployeeId !== by.employeeId) {
                        log().warn('员工授权代批被拒（非该团队协调者 Lead）', {
                            where: 'dasep-employee/employee-approvals#decide',
                            fields: { askId, byEmployeeId: by.employeeId, teamId: item.teamId, teamLeadId: team.leadEmployeeId ?? null, taskId: item.taskId },
                        })
                        return { ok: false, reason: 'forbidden', error: '你不是该授权所属团队的协调者（Lead），不能代批。' }
                    }
                }
            }
            // A6（2026-10-31）：真人代批的团队归属校验 —— 防跨团队互批（任意人可批任意员工的高危请求）。
            //
            // 判定口径（为什么不是「一律必须命中」）：
            // - 单机部署还没有真实用户身份（A1/S21 未接入），调用方缺省落到占位 `user:local` /
            //   `user:0000...0001`；对这些占位身份不做团队约束，否则本地单人使用会被自己配的
            //   团队成员列表挡死（谁都批不了，比不校验更糟）。
            // - 一旦调用方给出真实 `user:<uuid>`，且该 ask 所属团队**声明了真人成员**，就必须命中
            //   其中之一；团队没配真人成员 = 未声明审批人，保持旧语义放行（本地/小团队默认态）。
            if (by.kind === 'human' && item.teamId !== null && by.userId !== undefined && !isPlaceholderIdentity(by.userId)) {
                const team = await deps.teams.get(item.teamId)
                const humanMembers = (team?.members ?? []).filter((m) => m.memberType === 'human' && m.userId !== null)
                if (humanMembers.length > 0 && !humanMembers.some((m) => m.userId === by.userId)) {
                    log().warn('真人代批被拒（不属于该授权所属团队）', {
                        where: 'dasep-employee/employee-approvals#decide',
                        fields: {
                            askId,
                            userId: by.userId,
                            teamId: item.teamId,
                            teamName: item.teamName,
                            employeeId: item.employeeId,
                            toolName: item.toolName,
                            taskId: item.taskId,
                        },
                    })
                    return {
                        ok: false,
                        reason: 'forbidden',
                        error: `你不是「${item.teamName ?? '该授权所属团队'}」的成员，不能代批这条请求。请让该团队成员处理。`,
                    }
                }
            }
            // 归属会话从 ask 自身取 —— 不给调用方「传别人的会话」的机会。
            const res = respondApproval(item.id, allow, item.sessionId)
            if (!res.ok) {
                return {
                    ok: false,
                    reason: res.reason,
                    error: res.reason === 'not-found' ? '该授权请求已失效（已超时或已处理）。' : '授权请求的归属会话不符，未处理。',
                }
            }
            log().info('员工授权已决', {
                where: 'dasep-employee/employee-approvals#decide',
                fields: {
                    askId,
                    allow,
                    byKind: by.kind,
                    byId: by.kind === 'human' ? by.userId ?? 'user:local' : by.employeeId,
                    employeeId: item.employeeId,
                    toolName: item.toolName,
                    taskId: item.taskId,
                },
            })
            return { ok: true, item, outcome: allow ? 'allowed-once' : 'rejected' }
        },
    }

    return service
}

/**
 * 员工会话装配服务（S6）—— 按员工配置 spawn「可继续子代理」。
 *
 * 语义：
 *   openChat(employeeId)：员工须存在且 active；
 *     1) 幂等取该员工 chat 维度 active 会话（dasep_employee_session）→ 存在则**原样复用**
 *        （可继续：DSH 会话持久化，同一 sessionId 继续对话；冷恢复 S8 天然满足）；
 *     2) 无 → 调 DSH 进程内 SessionService（窄化 `ctx.sessions`，同 automation 访问
 *        `ctx.llm` 的纪律）create 新会话 → 成功后才写映射（先建后记，绝不记悬空 id）。
 *
 * 装配边界（模块不变量）：本服务只负责**建会话 + 映射 + 发消息**；persona / 能力白名单注入
 * 归 S7 的 host 插件 dasep-employee-assembly（assemble 追加 persona 段 + restrict 白名单外工具），
 * 模块侧不需要也不允许碰 DSH 装配链（模块 ctx 是普通对象，无事件接口）。
 */
import { randomUUID } from 'node:crypto'
import type { EmployeeChatKind, EmployeeDetail, EmployeeSession, IEmployeeSessionStore, DshPromptRequest } from '@dasep-ai/common'
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.session')

/** DSH 进程内 `sessions` 服务的窄接口（只声明本服务用到的面；运行时同源，见 dasep-session-delete 的 ctx.sessions.list()）。 */
export interface SessionsServiceNarrow {
    /**
     * 创建会话。契约对齐 DSH 官方 session/create 端点（vendor session-controller）：
     * 全部可选；返回 DSH 会话全键 session-<uuid>。
     */
    create(request?: {
        workspaceId?: string
        cwd?: string
        sessionId?: string
        agentPreset?: string
    }): Promise<{ sessionId: string; agentPreset?: string }>
    /**
     * 向已建会话提交提示词（chat/send）。契约对齐 DSH 官方 session/prompt 端点：
     * requestId 由调用方铸造（幂等标识）；mode=steer = 直接投喂一条用户消息。
     */
    prompt?(request: DshPromptRequest): Promise<{ accepted: true }>
    /**
     * 为会话安装模型选择（S18b）。契约对齐 DSH 官方 session/selectModel：
     * Session-local（只影响该会话下一次请求）；DSH 会顺带把选择持久化为新全局默认
     * （DSH 产品行为，聊天窗选模型同理；员工会话装配沿用该端点，副作用在文档注明）。
     */
    selectModel?(request: { sessionId: string; provider: string; model: string }): Promise<{ selected: { provider: string; model: string } }>
}

/** DSH 会话服务取用器：ctx 是完整 cordis 上下文（模块装配器透传），服务缺失返回 undefined。 */
export function getSessionsService(ctx: unknown): SessionsServiceNarrow | undefined {
    const c = ctx as { sessions?: unknown }
    const sessions = c.sessions as SessionsServiceNarrow | undefined
    if (sessions === undefined) return undefined
    // 运行时防御：create 必须可调用，否则按未装配处理（避免签名漂移静默炸）。
    return typeof (sessions as { create?: unknown }).create === 'function' ? sessions : undefined
}

/** chat/open 返回值（wire 形状）。 */
export interface EmployeeChatOpenResult {
    employeeId: string
    sessionId: string
    chatKind: EmployeeChatKind
    status: EmployeeSession['status']
    createdAt: number
    lastActiveAt: number
    /** true = 复用了既有会话（可继续）；false = 本次新建 */
    existing: boolean
}

/** 会话装配服务（注入员工/会话 store + DSH sessions 窄服务）。 */
export interface EmployeeSessionService {
    openChat(employeeId: string): Promise<EmployeeChatOpenResult>
    getChat(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    closeChat(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    /** S21 叫停：真人/Lead 叫停员工当前轮（interrupted_at 时间戳；不删 inbox；执行方暂停当前轮）。 */
    interrupt(employeeId: string): Promise<EmployeeChatOpenResult>
    /** S21 恢复：解除叫停（interrupted_at → null）。 */
    resume(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    /** S21 叫停状态查询（无会话 → undefined）。 */
    interruptState(employeeId: string): Promise<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | undefined>
    /**
     * 给员工单聊会话投喂一条消息（S7）：幂等 openChat（无会话先建）→ DSH session/prompt(steer)。
     * persona / 能力白名单由 host 插件 dasep-employee-assembly 在该会话的装配链上生效。
     */
    sendChat(employeeId: string, message: string): Promise<{ accepted: true; employeeId: string; sessionId: string }>
}

export function createEmployeeSessionService(deps: {
    employees: {
        get(id: string): Promise<EmployeeDetail | undefined>
    }
    sessions: IEmployeeSessionStore
    /** DSH 会话服务（可能未装配 → openChat 报「会话服务未装配」） */
    dshSessions: SessionsServiceNarrow | undefined
}): EmployeeSessionService {
    function toResult(s: EmployeeSession, existing: boolean): EmployeeChatOpenResult {
        return {
            employeeId: s.employeeId,
            sessionId: s.sessionId,
            chatKind: s.chatKind,
            status: s.status,
            createdAt: s.createdAt,
            lastActiveAt: s.lastActiveAt,
            existing,
        }
    }

    async function requireActiveEmployee(employeeId: string): Promise<EmployeeDetail> {
        const employee = await deps.employees.get(employeeId)
        if (employee === undefined) throw new Error(`员工不存在: ${employeeId}`)
        if (employee.status !== 'active') throw new Error(`员工已停用，无法建立会话: ${employeeId}`)
        return employee
    }

    /** 幂等打开员工单聊会话：可继续（复用 active 会话）或新建（DSH create 成功后落映射）。 */
    async function openChatImpl(employeeId: string): Promise<EmployeeChatOpenResult> {
        const employee = await requireActiveEmployee(employeeId)
        const existing = await deps.sessions.getActive(employeeId, 'chat')
        if (existing !== undefined) return toResult(existing, true)
        if (deps.dshSessions === undefined) {
            throw new Error('DSH 会话服务未装配（ctx.sessions 缺失），无法为员工建立会话')
        }
        const created = await deps.dshSessions.create({})
        if (typeof created.sessionId !== 'string' || created.sessionId === '') {
            throw new Error(`DSH 会话创建失败（返回无 sessionId）: ${JSON.stringify(created)}`)
        }
        // S18b 员工模型装配：员工显式设置了模型（<provider>:<modelId>）→ 会话装该模型；
        // 未设置 → 不动，DSH 用「模型与智能」默认模型。失败只 warn 不阻断（会话仍可用默认）。
        if (typeof employee.model === 'string' && employee.model !== '') {
            await applyEmployeeModel(created.sessionId, employee.model)
        }
        const recorded = await deps.sessions.record(employeeId, created.sessionId, 'chat')
        return toResult(recorded, false)
    }

    /**
     * S18b：为员工会话安装员工模型。解析 `<provider>:<modelId>`；窄服务无 selectModel /
     * DSH 拒绝受理 → warn 降级（会话继续用默认模型）。
     */
    async function applyEmployeeModel(sessionId: string, ref: string): Promise<void> {
        const sep = ref.indexOf(':')
        if (sep <= 0 || sep === ref.length - 1) {
            log().warn('员工模型引用格式非法，跳过装配（会话用默认模型）', { employeeModel: ref })
            return
        }
        const provider = ref.slice(0, sep)
        const model = ref.slice(sep + 1)
        if (deps.dshSessions === undefined || typeof deps.dshSessions.selectModel !== 'function') {
            log().warn('DSH 会话服务未装配 session/selectModel，员工模型装配跳过（会话用默认模型）', { sessionId })
            return
        }
        try {
            await deps.dshSessions.selectModel({ sessionId, provider, model })
        } catch (err) {
            log().warn('员工模型装配失败（会话继续用默认模型）', {
                sessionId,
                provider,
                model,
                error: String(err),
            })
        }
    }

    return {
        /** 幂等打开员工单聊会话：可继续（复用 active 会话）或新建（DSH create 成功后落映射）。 */
        async openChat(employeeId): Promise<EmployeeChatOpenResult> {
            return openChatImpl(employeeId)
        },

        async getChat(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.getActive(employeeId, 'chat')
            return s === undefined ? undefined : toResult(s, true)
        },

        async closeChat(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.close(employeeId, 'chat')
            return s === undefined ? undefined : toResult(s, false)
        },

        /** S21 叫停：真人/Lead 叫停员工当前轮（写 interrupted_at；不删 inbox；执行方暂停当前轮）。 */
        async interrupt(employeeId): Promise<EmployeeChatOpenResult> {
            const employee = await deps.employees.get(employeeId)
            if (employee === undefined) throw new Error(`员工不存在: ${employeeId}`)
            if (employee.status !== 'active') throw new Error(`员工已停用: ${employeeId}`)
            const s = await deps.sessions.setInterrupted(employeeId, 'chat', Date.now())
            if (s === undefined) throw new Error(`员工会话不存在（先 openChat 建会话）: ${employeeId}`)
            return toResult(s, true)
        },

        /** S21 恢复：真人解除叫停（interrupted_at → null）。 */
        async resume(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.setInterrupted(employeeId, 'chat', null)
            return s === undefined ? undefined : toResult(s, true)
        },

        /** S21 查询叫停状态（无会话 → undefined；中断 → interruptedAt 时间戳）。 */
        async interruptState(employeeId): Promise<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | undefined> {
            const s = await deps.sessions.getActive(employeeId, 'chat')
            return s === undefined ? undefined : { employeeId, interrupted: s.interruptedAt !== null, interruptedAt: s.interruptedAt }
        },

        async sendChat(employeeId, message): Promise<{ accepted: true; employeeId: string; sessionId: string }> {
            const text = typeof message === 'string' ? message.trim() : ''
            if (text === '') throw new Error('消息不能为空')
            // 幂等 open：无会话先建（先建后记；员工须 active——openChatImpl 内已校验）。
            const opened = await openChatImpl(employeeId)
            if (deps.dshSessions === undefined || typeof deps.dshSessions.prompt !== 'function') {
                throw new Error('DSH 会话服务未装配（ctx.sessions.prompt 缺失），无法发送消息')
            }
            const requestId = `employee-chat-${randomUUID()}`
            const accepted = await deps.dshSessions.prompt({
                requestId,
                sessionId: opened.sessionId,
                mode: 'steer',
                content: [{ type: 'text', text }],
            })
            if (!accepted.accepted) throw new Error(`DSH 会话拒绝受理消息: ${JSON.stringify(accepted)}`)
            return { accepted: true, employeeId, sessionId: opened.sessionId }
        },
    }
}

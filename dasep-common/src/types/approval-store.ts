/**
 * 进程内「只读档授权问答」共享 store（dasep-common / types）。
 *
 * 链路（只读档写/命令类工具被 skill-guard 拦下时）：
 *
 *   模型工具调用 → skill-guard `tools/pre-execute` 返回 `{ kind: 'ask' }`
 *     → vendor serviceAsk → ApprovalService.request → `approval/request` 瀑布
 *     → dasep-approval answerer（DSH 进程插件）调本模块 `askForApproval` 挂 pending
 *     → 前端轮询 `dasep/approval/pending` 取到 → 输入框下方弹出授权条
 *     → 用户点「授权/禁止操作」 → `dasep/approval/respond` → 本模块 settle
 *     → answerer 把 outcome 返回瀑布 → allowed-once=放行一次 / rejected=拒绝并停止本回合
 *
 * 与 sandbox-mode-store 同款「同进程单例」：answerer 插件（DSH 进程）写 pending，
 * dasep-tools 控制器（DSH 进程）供前端查询/回应，共享同一个模块实例。
 * 审计（approval/asked + approval/decided 落会话日志）由 ApprovalService 自动完成，本模块不管。
 */

/** 一次授权问答的展示信息（前端授权条用）。 */
export interface ApprovalAskView {
    /** 授权请求 id（前端回应时回传）。 */
    id: string
    /** 会话 id（agent.id = SessionId）。 */
    sessionId: string
    /** 被拦工具名（write / edit / str_replace_editor / pwsh / bash）。 */
    toolName: string
    /** 模型侧原因（skill-guard 的拒绝/询问文案）。 */
    reason: string
    /** 展示文案（zh/en；前端优先取 zh）。 */
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    /** 发起时刻（epoch ms，前端可显示超时倒计时）。 */
    askedAt: number
}

/** 授权问答的最终结果（与 approval 通道 outcome 对齐）。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected'

/** pending 项（展示信息 + settle 回调 + 超时句柄）。 */
interface PendingEntry {
    view: ApprovalAskView
    settle: (outcome: ApprovalOutcome) => void
    timer: NodeJS.Timeout
}

/** 未回应授权请求的默认存活时间（ms）：超时按「禁止操作」处理，不挂起模型。 */
export const APPROVAL_ASK_TIMEOUT_MS = 120_000

const pending = new Map<string, PendingEntry>()

/* ── 回合级授权/拒绝标记 ─────────────────────────────────────────────────────────
 * 「授权后继续」= 授权一次，**当前模型回合**内后续写/命令调用直接放行；「禁止后停止」
 * = 拒绝一次，当前回合后续写/命令调用直接拒绝、不再弹窗。
 * skill-guard 在 pre-step 记录每回合开始时刻（turnStartAt），pre-execute 时比较
 * 标记时刻 ≥ turnStartAt 判定本回合是否已决。标记由 respond/超时写入（同进程单例）。
 * --------------------------------------------------------------------------- */

const turnGrantedAt = new Map<string, number>()
const turnRejectedAt = new Map<string, number>()

/** 记录本回合已授权（respond allow=true 时写）。 */
export function markTurnGranted(sessionId: string): void {
    turnGrantedAt.set(sessionId, Date.now())
}

/** 记录本回合已拒绝（respond allow=false / 超时未操作时写）。 */
export function markTurnRejected(sessionId: string): void {
    turnRejectedAt.set(sessionId, Date.now())
}

/** 最近一次授权时刻（无则 undefined）。 */
export function getTurnGrantedAt(sessionId: string): number | undefined {
    return turnGrantedAt.get(sessionId)
}

/** 最近一次拒绝时刻（无则 undefined）。 */
export function getTurnRejectedAt(sessionId: string): number | undefined {
    return turnRejectedAt.get(sessionId)
}

/** 清理会话的回合标记（切走会话/会话关闭时可选调用，避免无界增长）。 */
export function clearTurnMarks(sessionId: string): void {
    turnGrantedAt.delete(sessionId)
    turnRejectedAt.delete(sessionId)
}

/**
 * 挂起一次授权问答（answerer 调）。
 * @returns 用户最终决定（'allowed-once'=授权 / 'rejected'=禁止或超时）。
 */
export function askForApproval(ask: {
    sessionId: string
    toolName: string
    reason: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }
}): Promise<ApprovalOutcome> {
    const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `ask-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const view: ApprovalAskView = {
        id,
        sessionId: ask.sessionId,
        toolName: ask.toolName,
        reason: ask.reason,
        ...(ask.displayReason === undefined ? {} : { displayReason: ask.displayReason }),
        askedAt: Date.now(),
    }
    return new Promise<ApprovalOutcome>((resolve) => {
        // 超时兜底：用户 120s 未操作 → 按「禁止」处理（fail-closed，模型收到拒绝即停；
        // 并写回合拒绝标记，本回合后续写/命令调用不再弹窗）。
        const timer = setTimeout(() => {
            const entry = pending.get(id)
            if (entry === undefined) return
            pending.delete(id)
            markTurnRejected(entry.view.sessionId)
            entry.settle('rejected')
        }, APPROVAL_ASK_TIMEOUT_MS)
        pending.set(id, { view, settle: resolve, timer })
    })
}

/** 列出当前挂起的授权问答（前端轮询；可只取某会话）。 */
export function listPendingApprovals(sessionId?: string): readonly ApprovalAskView[] {
    const out: ApprovalAskView[] = []
    for (const { view } of pending.values()) {
        if (sessionId === undefined || view.sessionId === sessionId) out.push(view)
    }
    return out
}

/**
 * 回应一次授权问答（前端点「授权/禁止操作」调）。
 * @returns true=已消费；false=该 id 不存在（已超时/已回应/从未存在）。
 */
export function respondApproval(id: string, allow: boolean): boolean {
    const entry = pending.get(id)
    if (entry === undefined) return false
    pending.delete(id)
    clearTimeout(entry.timer)
    if (allow) markTurnGranted(entry.view.sessionId)
    else markTurnRejected(entry.view.sessionId)
    entry.settle(allow ? 'allowed-once' : 'rejected')
    return true
}

/**
 * 进程内「授权问答」共享 store（dasep-common / types）。
 *
 * ## 链路
 *
 * 模型工具调用 → skill-guard `tools/pre-execute` 返回 `{ kind: 'ask' }`
 *   → vendor `serviceAsk` → `ApprovalService.request` → `approval/request` 瀑布
 *   → dasep-approval answerer（DSH 进程插件）调本模块 `askForApproval` 挂 pending
 *   → 前端轮询 `dasep/approval/pending` 取到 → 输入框上方弹出授权条
 *   → 用户点「允许/禁止」 → `dasep/approval/respond` → 本模块 settle
 *   → answerer 把 outcome 返回瀑布 → `allowed-once`=放行 / `rejected`=拒绝
 *
 * ## 两种作用域（2026-10-13 起）
 *
 * 同一个弹条服务两条来源，**作用域不同**，前端按钮文案按 `scope` 区分：
 *
 * | 来源 | scope | 语义 |
 * |---|---|---|
 * | 策略询问（矩阵决策为 `ask`） | `'turn'` | 授权后**本回合内同格**（同一工具组 / 命令类 / 保护路径）的后续询问直接放行 |
 * | 沙箱提权（vendor `approveEscalation`） | `'once'` | 仅本次生效 —— vendor 明写 "applies only to this call"，记忆无从生效 |
 *
 * 「同格」的键就是矩阵判定出来的 `source`（`tools.webFetch` / `commands.dangerous` /
 * `paths.protected`）——即用户批准的是**一类操作**，不是一个工具名。
 *
 * ⚠️ **为什么不能把作用域塞进 approval 通道的返回值**：vendor
 * `user-approval/src/index.ts#decide` 会把非词表返回归一成 `unavailable`
 * （`OUTCOMES.includes(outcome) ? outcome : 'unavailable'`），`allowed-once` 是唯一授权值。
 * 所以回合记忆**只能存在本模块**（同进程单例），由 skill-guard 在下一次
 * `tools/pre-execute` 时读取 —— 这也是 `approval-store` 必须与拦截器同进程的原因。
 *
 * ## 回合边界
 *
 * 靠 `agent/pre-step` 的载荷 `{ agent, turn, step }`：`noteTurn` 发现 `turn` 变化即清空该会话
 * 的已授权集合（`turn-grants.ts` 订阅）。因此「授权一次」只覆盖**当前回合**，用户下一条消息
 * （新回合）重新开始询问。
 *
 * ## 会话级「始终允许」（2026-11-10 起）
 *
 * 前端第三个选项传 `remember='session'` → 除回合记忆外再写一份 `sessionGrants`，**跨回合有效
 * 但不出本会话**：`noteTurn` 不清它，`agent/disposed` → `clearTurnMarks` 一并清，进程重启即失。
 * skill-guard 询问前读统一入口 `hasGrant`（回合 ∪ 会话）直接放行，不再走 ask 通道。
 * 沙箱提权（'once'）2026-11-15 起也可带 `grantKey`（v3 补丁登记，键 = `escalation:工具:目录`）：
 * 用户点「始终允许」写会话记忆，fs/shell 自动提权补丁下次先查 `hasGrant` 命中即免弹直接放行。
 * 但「仅本次允许」仍只放行当次、不写任何记忆（回合记忆仅策略询问有）。
 *
 * ## 与 sandbox-mode-store 同款
 *
 * 「同进程单例」：answerer 插件（DSH 进程）写 pending，dasep-tools 控制器（DSH 进程）
 * 供前端查询/回应，skill-guard（DSH 进程）读回合授权 —— 共享同一个模块实例。
 * 审计（`approval/asked` + `approval/decided` 落会话日志）由 ApprovalService 自动完成，本模块不管。
 */

/** 授权作用域：`turn`=本回合内同格不再询问；`once`=仅本次生效。 */
export type ApprovalScope = 'turn' | 'once'

/**
 * 回应的「记忆档位」（`approval/respond` 可选参数；2026-11-10 第三个选项「始终允许」）。
 * 目前只有 `'session'`：本会话内**跨回合**记住该格子，直到 agent 销毁 / 进程重启。
 * 省略 = 只写回合记忆（老行为）。⚠️ 仅对 `scope='turn'` + 有 `grantKey` 的策略询问生效；
 * 沙箱提权（'once'）无论传什么都不记 —— vendor 明写 "applies only to this call"。
 */
export type ApprovalRemember = 'session'

/** 一次授权问答的展示信息（前端授权条用）。 */
export interface ApprovalAskView {
    /** 授权请求 id（前端回应时回传）。 */
    id: string
    /** 会话 id（agent.id = SessionId）。 */
    sessionId: string
    /** 被拦工具名（write / edit / str_replace_editor / pwsh / bash / web_fetch …）。 */
    toolName: string
    /**
     * 本次工具调用的 callId（`ToolCallNode.callId`，来自模型工具的 `exec.callId`）。
     * 前端用它把授权条**精确锚定**到会话里对应的 ToolCard（而非退而求其次按 `toolName`
     * 近似匹配最近的同工具卡片）。沙箱提权等无工具运行时上下文的来源可能没有此值，故可选。
     */
    callId?: string
    /** 模型侧原因（skill-guard 的询问文案 / 围栏提权的 justification）。 */
    reason: string
    /** 展示文案（zh/en；前端优先取 zh）。 */
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    /** 发起时刻（epoch ms，前端可显示超时倒计时）。 */
    askedAt: number
    /**
     * 这条 ask 的失效时刻（epoch ms）= askedAt + 实际超时窗口。
     * 聊天窗 120s；**数字员工的无 UI 会话 30 分钟**（见 HEADLESS_APPROVAL_TIMEOUT_MS）。
     * 前端据此算倒计时，不要自己写死 120s（否则员工会话的条会「显示已过期但其实还活着」）。
     */
    expiresAt: number
    /**
     * 作用域（前端据此渲染按钮与说明）。
     * 默认 `'once'` —— 认不出来源时**绝不**许诺「本回合不再问」（fail-safe 方向）。
     */
    scope: ApprovalScope
    /**
     * 是否「沙箱提权到完全访问」—— 区分「授权写入」与「完全控制」的关键标记。
     * - `true`  = 沙箱围栏拦下的越界写 / 越权操作，经 vendor `approveEscalation` 发起；
     *   本质是临时把沙箱升到「完全访问」，**仅本次**生效，不写本回合授权记忆。
     * - `false` = 矩阵决策为 `ask` 的策略询问（web_fetch / 受保护路径 / 危险命令等）；
     *   用户授权的是「本次操作」，本回合内同类不再问。
     * 来源：answerer 调 `takePolicyAsk(callId)` 取不到（=沙箱提权）即 `true`。
     * 默认 `true`（fail-safe：认不出宁可当「提权」高亮，也不悄悄许诺「本回合免问」）。
     */
    escalation: boolean
    /**
     * 同格判定的键。策略询问 = 矩阵 `source`（如 `tools.webFetch`）；沙箱提权 =
     * v3 补丁登记的 `escalation:工具:目录`（2026-11-15 起，供「始终允许」写会话记忆）。
     * 缺省 = 不可记忆（「始终允许」不出现）。
     */
    grantKey?: string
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

/**
 * **无 UI 会话**（数字员工跑的任务会话）的授权存活时间（2026-10-29）。
 *
 * 为什么必须单独一套：员工会话没有聊天窗，`approval/request` 挂起后**没有人看得见** ——
 * 120s 一到就静默按拒绝处理，员工的任务于是「莫名其妙失败」。任务板接上审批后，
 * 人需要时间发现并处理，所以给这类会话 30 分钟窗口；超时仍然 fail-closed。
 *
 * 判定靠 `markHeadlessSession`（员工模块在 record / 启动预热时登记，进程内集合）。
 */
export const HEADLESS_APPROVAL_TIMEOUT_MS = 30 * 60_000

/**
 * 2026-12-09：与 `user-question-store.ts` 同款，把模块级状态收敛到 globalThis 进程级真单例。
 *
 * DSH 以 `node --import tsx/esm` 加载 host/*.ts 源码，而功能模块后端是 tsc 编译的
 * dist/*.js 经原生 ESM 加载；叠加 pnpm 软链 / preserve-symlinks，同一份 common 会被加载
 * 成多份模块实例。本模块原先的 5 个模块级 Map/Set 会各自分裂，典型后果：
 *   - 员工后端调 `markHeadlessSession` 登记无 UI 会话 → host answerer 侧 `isHeadlessSession`
 *     读不到 → 授权条 120s 就超时（本该 30 分钟），员工任务莫名失败；
 *   - `registerPolicyAsk`（skill-guard）与 `takePolicyAsk`（answerer）分属两侧 → 作用域判错；
 *   - `responseApproval` 写的回合/会话授权记忆，skill-guard 侧读不到 → 「始终允许」失效。
 *
 * 只改声明处：以下 5 个变量全部指向同一个全局对象，后续所有读写代码一字不动。
 */
interface ApprovalStoreState {
    pending: Map<string, PendingEntry>
    headlessSessions: Set<string>
    // TS 接口在同一文件内可前向引用（TurnState / PolicyAsk 定义在本段之后）。
    turns: Map<string, TurnState>
    sessionGrants: Map<string, Set<string>>
    policyAsks: Map<string, PolicyAsk>
}

const APPROVAL_GLOBAL_KEY = '__dasepApprovalStoreV1__'

function approvalState(): ApprovalStoreState {
    const g = globalThis as typeof globalThis & { [APPROVAL_GLOBAL_KEY]?: ApprovalStoreState }
    let s = g[APPROVAL_GLOBAL_KEY]
    if (s === undefined) {
        s = {
            pending: new Map(),
            headlessSessions: new Set(),
            turns: new Map(),
            sessionGrants: new Map(),
            policyAsks: new Map(),
        }
        g[APPROVAL_GLOBAL_KEY] = s
    }
    return s
}

const approvalStore = approvalState()
const pending = approvalStore.pending

/* ── 无 UI 会话登记表 ────────────────────────────────────────────────────────────
 * sessionId 集合，由数字员工模块维护（建会话时登记、启动时按库预热）。
 * 为什么不在这里查库：本模块必须保持同步、零 IO（挂在 approval 通道的关键路径上）。
 * --------------------------------------------------------------------------- */

const headlessSessions = approvalStore.headlessSessions

/** 登记/注销「这个会话没有 UI」（数字员工会话全部走这里）。 */
export function markHeadlessSession(sessionId: string, on = true): void {
    if (sessionId === '') return
    if (on) headlessSessions.add(sessionId)
    else headlessSessions.delete(sessionId)
}

/** 该会话是否无 UI（决定用长超时）。 */
export function isHeadlessSession(sessionId: string): boolean {
    return headlessSessions.has(sessionId)
}

/** 清空登记（测试用）。 */
export function clearHeadlessSessions(): void {
    headlessSessions.clear()
}

/* ── 回合级授权记忆 ──────────────────────────────────────────────────────────────
 * 键 = (sessionId, 矩阵 source)。回合号变化即整表失效（noteTurn）。
 * ⚠️ 只记「已批准」，**不记「已拒绝」**：拒绝只否掉那一次调用；同类操作再发起仍会询问
 * （交给模型自己去判断要不要换做法，而不是我们替它把一整类操作封死一整个回合）。
 * --------------------------------------------------------------------------- */

interface TurnState {
    /** 当前回合号（来自 `agent/pre-step` 载荷）。 */
    turn: number
    /** 本回合内已获授权的格子（矩阵 source）。 */
    granted: Set<string>
}

const turns = approvalStore.turns

/**
 * 记录会话当前回合号（`agent/pre-step` 时调）。回合号变化 → 清空该会话已授权集合。
 * 同回合重复调用是幂等的（每个 step 都会来一次，不能把手里的授权冲掉）。
 */
export function noteTurn(sessionId: string, turn: number): void {
    const prev = turns.get(sessionId)
    if (prev !== undefined && prev.turn === turn) return
    turns.set(sessionId, { turn, granted: new Set() })
}

/** 本回合内该格子是否已获授权（skill-guard 询问前查）。 */
export function hasTurnGrant(sessionId: string, grantKey: string): boolean {
    return turns.get(sessionId)?.granted.has(grantKey) === true
}

/** 记一次「本回合同格已授权」（respond allow 时写）。 */
function grantTurn(sessionId: string, grantKey: string): void {
    const state = turns.get(sessionId)
    if (state === undefined) {
        // 没见过 pre-step（理论上不会：pre-step 先于本回合任何工具调用）→ 记在哨兵回合上，
        // 下一个真回合的 noteTurn 会把它清掉 —— 退化成「只问一次」，不会漏问。
        turns.set(sessionId, { turn: Number.NaN, granted: new Set([grantKey]) })
        return
    }
    state.granted.add(grantKey)
}

/* ── 会话级授权记忆（「始终允许」）──────────────────────────────────────────────
 * 键同为 (sessionId, 矩阵 source)，但**不随回合号变化失效**：`noteTurn` 只清 `turns`。
 * 生命周期 = agent 存活期（`agent/disposed` → `clearTurnMarks` 一并清）+ 本进程内存，
 * 不落盘、不跨会话、不跨重启 —— 「始终」严格限定在**当前会话**，不会静默放宽长期策略。
 * --------------------------------------------------------------------------- */

const sessionGrants = approvalStore.sessionGrants

/** 记一次「本会话内该格子始终允许」（respond allow + remember='session' 时写）。 */
function grantSession(sessionId: string, grantKey: string): void {
    const set = sessionGrants.get(sessionId)
    if (set === undefined) sessionGrants.set(sessionId, new Set([grantKey]))
    else set.add(grantKey)
}

/** 本会话内该格子是否已被「始终允许」（调试 / 测试读面）。 */
export function hasSessionGrant(sessionId: string, grantKey: string): boolean {
    return sessionGrants.get(sessionId)?.has(grantKey) === true
}

/**
 * skill-guard 询问前的**统一读面**：回合记忆 ∪ 会话记忆。
 * 命中任一档即放行，不再挂 ask（而不是先弹卡再由前端自动点允许）。
 */
export function hasGrant(sessionId: string, grantKey: string): boolean {
    return hasTurnGrant(sessionId, grantKey) || hasSessionGrant(sessionId, grantKey)
}

/** 清空某会话的回合 + 会话记忆（agent 销毁 / 会话关闭时调，避免无界增长）。 */
export function clearTurnMarks(sessionId: string): void {
    turns.delete(sessionId)
    sessionGrants.delete(sessionId)
}

/** 清空全部回合 + 会话记忆（测试用）。 */
export function resetTurnGrants(): void {
    turns.clear()
    sessionGrants.clear()
}

/* ── 策略询问登记表（callId → 格子）──────────────────────────────────────────────
 * 策略询问与沙箱提权**走同一个 approval 通道**，且 vendor 的 `PreToolDecision.ask` 只有
 * `reason` / `displayReason` 两个自由字段（没有位置放作用域）。所以 skill-guard 在返回
 * `{kind:'ask'}` 之前，把 `callId → { sessionId, grantKey }` 登记到本表；answerer 收到
 * 同 callId 的审批请求时取出，即知这是「策略询问」（可本回合记忆）还是「围栏提权」（仅本次）。
 * 不依赖文案前缀匹配 —— vendor 的措辞改了也不会失效。
 * --------------------------------------------------------------------------- */

interface PolicyAsk {
    sessionId: string
    grantKey: string
    at: number
}

const policyAsks = approvalStore.policyAsks
const POLICY_ASK_TTL_MS = 5 * 60_000

/** 登记「这次调用是策略询问」（skill-guard 返回 ask 前调）。 */
export function registerPolicyAsk(callId: string, sessionId: string, grantKey: string): void {
    prunePolicyAsks()
    policyAsks.set(callId, { sessionId, grantKey, at: Date.now() })
}

/**
 * 取出并消费登记（answerer 收到审批请求时调）。
 * @returns 登记信息；`undefined` = 不是策略询问（即沙箱提权）→ 作用域按 `'once'`。
 */
export function takePolicyAsk(callId: string): PolicyAsk | undefined {
    const hit = policyAsks.get(callId)
    if (hit === undefined) return undefined
    policyAsks.delete(callId)
    return hit
}

/** 清理过期登记（审批通道不可用 = 登记永不被消费，必须有界）。 */
function prunePolicyAsks(): void {
    if (policyAsks.size < 64) return
    const cutoff = Date.now() - POLICY_ASK_TTL_MS
    for (const [callId, entry] of policyAsks) {
        if (entry.at < cutoff) policyAsks.delete(callId)
    }
    // 极端兜底：宁可丢回合记忆（退化成每次询问），也不让这张表无界增长。
    if (policyAsks.size >= 512) policyAsks.clear()
}

/**
 * 挂起一次授权问答（answerer 调）。
 * @returns 用户最终决定（'allowed-once'=允许 / 'rejected'=禁止或超时）。
 */
export function askForApproval(ask: {
    sessionId: string
    toolName: string
    /** 本次工具调用的 callId（B0：前端精确锚定 ToolCard 用）。无则忽略。 */
    callId?: string
    reason: string
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    /** 作用域；给 `'turn'` 时必须同时给 `grantKey`，否则按 `'once'` 处理。 */
    scope?: ApprovalScope
    /** 是否沙箱提权到完全访问（true=提权；false=策略授权）；缺省按 `scope` 推断。 */
    escalation?: boolean
    /** 同格键（矩阵 source）。 */
    grantKey?: string
    /**
     * 显式指定超时（ms）。不传 → 按会话类型选：无 UI 会话（数字员工）30 分钟，其余 120s。
     * 调用方（answerer）通常不用传；留出口是给「我知道这次要等很久」的场景。
     */
    timeoutMs?: number
}): Promise<ApprovalOutcome> {
    const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `ask-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    // 只有「策略询问 + 有格子键」才允许本回合记忆；其余一律 once（fail-safe）。
    // grantKey 只要存在就随 view 下发（2026-11-15 v3：提权 ask 也可带 grantKey 供「始终允许」）。
    const turnScoped = ask.scope === 'turn' && ask.grantKey !== undefined
    const timeoutMs =
        ask.timeoutMs !== undefined && ask.timeoutMs > 0
            ? ask.timeoutMs
            : isHeadlessSession(ask.sessionId)
              ? HEADLESS_APPROVAL_TIMEOUT_MS
              : APPROVAL_ASK_TIMEOUT_MS
    const askedAt = Date.now()
    const view: ApprovalAskView = {
        id,
        sessionId: ask.sessionId,
        toolName: ask.toolName,
        ...(ask.callId === undefined ? {} : { callId: ask.callId }),
        reason: ask.reason,
        ...(ask.displayReason === undefined ? {} : { displayReason: ask.displayReason }),
        askedAt,
        expiresAt: askedAt + timeoutMs,
        scope: turnScoped ? 'turn' : 'once',
        escalation: ask.escalation ?? !turnScoped,
        ...(ask.grantKey !== undefined ? { grantKey: ask.grantKey } : {}),
    }
    return new Promise<ApprovalOutcome>((resolve) => {
        // 超时兜底：无人操作 → 按「禁止」处理（fail-closed，模型收到拒绝即停）。
        // 注意超时**不写**任何回合记忆 —— 没人表态就不该替用户放行，也不该替他封掉一整类操作。
        const timer = setTimeout(() => {
            const entry = pending.get(id)
            if (entry === undefined) return
            pending.delete(id)
            entry.settle('rejected')
        }, timeoutMs)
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
 * 回应一次授权问答的归属校验结果（2026-10-29）。
 *
 * `session-mismatch` 是**不消费**的：那条 ask 仍挂在原会话上，等它自己的授权条回应
 * （或 120s 超时按拒绝处理）。绝不因为「有人点错了」就把别的会话的请求放行/拒掉。
 */
export type ApprovalRespondOutcome = { ok: true } | { ok: false; reason: 'not-found' | 'session-mismatch' }

/**
 * 回应一次授权问答（前端点「允许/禁止」调）。
 *
 * @param sessionId 回应方所属会话（可选）。给了就必须与该 ask 的会话一致 —— 多会话/多员工
 *   并发时，A 会话的授权条不能批掉 B 会话的请求（此前 `respondApproval(id)` 只认 id，
 *   谁拿到 id 都能批）。省略 = 不做归属校验（任务中心的全局汇总入口）。
 * @param remember `'session'` = 前端点「始终允许」：写一份会话级记忆。
 *   策略询问（`scope='turn'`）额外写回合记忆（老行为）；沙箱提权（`scope='once'`）只要
 *   view 带 `grantKey`（v3 补丁登记）也写会话记忆 —— 提权补丁下次查 `hasGrant` 免弹。
 *   两者都没有 grantKey 时静默忽略，绝不许诺做不到的事。
 * @returns ok=true 已消费；`not-found` = 已超时/已回应/从未存在；`session-mismatch` = 归属不符。
 */
export function respondApproval(
    id: string,
    allow: boolean,
    sessionId?: string,
    remember?: ApprovalRemember,
): ApprovalRespondOutcome {
    const entry = pending.get(id)
    if (entry === undefined) return { ok: false, reason: 'not-found' }
    if (sessionId !== undefined && sessionId !== '' && entry.view.sessionId !== sessionId) return { ok: false, reason: 'session-mismatch' }
    pending.delete(id)
    clearTimeout(entry.timer)
    if (allow && entry.view.grantKey !== undefined) {
        // 回合记忆只给策略询问（提权类「仅本次允许」必须只放行当次，不产生任何免弹）。
        if (entry.view.scope === 'turn') grantTurn(entry.view.sessionId, entry.view.grantKey)
        if (remember === 'session') grantSession(entry.view.sessionId, entry.view.grantKey)
    }
    entry.settle(allow ? 'allowed-once' : 'rejected')
    return { ok: true }
}

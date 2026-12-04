/**
 * userQuestionStore ——「模型任务中途询问确认」的前端统一数据源。
 *
 * ## 两条数据通道，一个出口
 *
 * ① 真链路（DSH `ask_user_question`）：vendor 工具 → `host/dasep-user-questions.ts`
 *    answerer 接管 `user-questions/request` 瀑布 → 同进程 pending 表 → 本 store 轮询
 *    `dasep/user-question/pending` → 页面弹 `QuestionOverlay` → 提交走
 *    `dasep/user-question/respond` settle，模型工具解除等待。
 * ② 本地调用：`requestAsk()` 直接挂一条本地 pending，返回 Promise<答案>，供任何业务
 *    代码在不需要后端的情况下问一句（如「选哪种导出格式」）。
 *
 * 两者合并成同一份 `snapshot`，页面只用 `useUserQuestions()` + `pickUserQuestion()`，
 * 不关心来源。这也让「弹层放 dasep-component、主程序 / 群聊 / 单聊三处复用」成立。
 *
 * ## 为什么轮询而不是 SSE
 *
 * 与 `PermissionAskBar` / `approvalPendingStore` 同款：dasep 的 DSH RPC 通道是
 * `client-request` HTTP，remote waterfall 只往 `ctx.remote` 转发，自研前端拿不到那条
 * 流。轮询**带门禁**（2026-11-14 用户口径，与「审批状态轮询」设置同哲学）：
 * `ask_user_question` 的问题只能由**正在跑的回合**产生，空闲期轮询毫无收益——
 * 页面通过 `setUserQuestionWorking()` 回报「本页有回合在跑」，只在「有回合在跑」或
 * 「已拉到挂起问询」时 800ms 快拍，否则轮询完全停止（零空闲流量）。挂载 / 订阅 /
 * working 跃迁都会立即补拍一拍，存量问询不丢。且**全局单实例**——三处页面同时
 * 挂载也只跑一条轮询，不会各拉一份。
 *
 * ## 会话归属
 *
 * 每条 pending 带 `sessionId`（host 侧取 DSH `agent.id`；无 UI 上下文为 `'global'`）。
 * 页面调用 `pickUserQuestion(list, scopes)` 时传自己的会话标识，只显示归属自己的那条；
 * 群聊把 teamId 与运行中员工的 sessionId 一起传进去。带 `sessionId` 的 respond
 * 后端会做归属校验，防 A 会话答掉 B 会话的问题。
 */
import { useSyncExternalStore } from 'react'
import { createRpcClient, type RpcClient } from '../chat-view/services/client.ts'
import type { AskAnswer, AskRequest, AskRespondResult } from '../components/QuestionOverlay.tsx'

/** `requestAsk()` 的入参。 */
export interface AskRequestInput {
    questions: AskRequest['questions']
    /** 卡片标题。 */
    title?: string
    /** 标题下的说明。 */
    description?: string
    /** 归属 scope（一般传 sessionId / teamId）；缺省 `'global'`，所有页面都能兜底显示。 */
    scope?: string
    /** 自定义失效时刻；缺省按 timeoutMs 计算。 */
    expiresAt?: number
    /** 本地请求的存活时间（ms），默认 5 分钟；超时 Promise resolve(null)。 */
    timeoutMs?: number
}

interface LocalEntry {
    req: AskRequest
    resolve: (answer: AskAnswer | null) => void
    timer: ReturnType<typeof setTimeout>
}

/** 快拍：有挂起问询（模型在等人）或本页回合在跑时用；其余情况轮询完全停止（见文件头）。
 * 2026-11-14 用户口径：800ms 太密，放宽到 2s —— 问询卡最坏 2s 才弹出，可接受。 */
const POLL_ACTIVE_MS = 2_000
/** 空闲慢拍：页面挂载着、但没有回合在跑时，不硬停（确定性选人/建人卡在回合结束后才挂出，
 * 硬停就拉不到）。2026-12-03：从 15s 降到 3s —— 选择框在回合结束后才挂出，15s 慢拍容易
 * 在 60s 问询窗口内只补到一两拍，人来不及看到；3s 兼顾可见性与空闲流量。 */
const POLL_IDLE_MS = 3_000
const DEFAULT_TIMEOUT_MS = 5 * 60_000

const listeners = new Set<() => void>()
/** useSyncExternalStore 的快照：只在数据真变化时换引用，避免无限重渲染。 */
let snapshot: readonly AskRequest[] = []
let rpcRows: readonly AskRequest[] = []
const localRows: LocalEntry[] = []
let rpcRef: RpcClient | null = null
let polling = false
let timer: ReturnType<typeof setTimeout> | null = null
let localSeq = 0
/** 任一挂载页面回报的「本页有回合在跑」；true 时快拍轮询，false 且无挂起时停轮询。 */
let workingHint = false

function emit(): void {
    for (const listener of listeners) {
        try {
            listener()
        } catch {
            /* 单个订阅者抛错不扩散 */
        }
    }
}

function rebuild(): void {
    snapshot = [...rpcRows, ...localRows.map((e) => e.req)]
    emit()
}

function getRpc(): RpcClient {
    if (rpcRef === null) rpcRef = createRpcClient()
    return rpcRef
}

/**
 * 页面可注入自己已有的 RpcClient（如 Chat 页 `useMemo(() => createRpcClient())`），
 * 不注入则 store 懒建一个。两者都只用于这两个 HTTP 方法，不会额外连 WebSocket。
 */
export function setUserQuestionRpc(rpc: RpcClient | null): void {
    rpcRef = rpc
}

/** 轮询去重：同一批 pending 反复拉到时不换 snapshot，避免 800ms 无谓重渲染整页。 */
function sameRows(a: readonly AskRequest[], b: readonly AskRequest[]): boolean {
    if (a.length !== b.length) return false
    return a.every((r, i) => {
        const o = b[i]
        return o !== undefined
            && r.id === o.id
            && r.sessionId === o.sessionId
            && r.expiresAt === o.expiresAt
    })
}

async function poll(): Promise<void> {
    try {
        const rows = await getRpc().userQuestionPending()
        // 只取弹层需要的字段：后端视图里的 askedAt / callId 不进 UI 契约。
        const nextRows = rows.map((v) => ({
            id: v.id,
            ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
            questions: v.questions,
            ...(v.expiresAt !== undefined ? { expiresAt: v.expiresAt } : {}),
        }))
        if (!sameRows(rpcRows, nextRows)) {
            rpcRows = nextRows
            rebuild()
        }
    } catch {
        // 通道瞬断 / 服务未就绪：保持现状，下一拍再试，不打断用户。
    }
}

function stopPolling(): void {
    if (timer !== null) {
        clearTimeout(timer)
        timer = null
    }
    polling = false
}

function ensurePolling(): void {
    if (polling || listeners.size === 0) return
    polling = true
    const run = async (): Promise<void> => {
        if (listeners.size === 0) {
            stopPolling()
            return
        }
        await poll()
        if (listeners.size === 0) {
            stopPolling()
            return
        }
        // 门禁判档：回合在跑 / 已有挂起问询 → 2s 快拍；页面挂着但空闲 → 15s 慢拍（确定性
        // 选人卡在回合结束后才挂出，硬停会拉不到）；无挂载者才彻底停轮询。
        const interval = snapshot.length === 0 && !workingHint ? POLL_IDLE_MS : POLL_ACTIVE_MS
        timer = setTimeout(() => void run(), interval)
    }
    void run()
}

/** 订阅问询列表变化（useSyncExternalStore 用）。第一个订阅者启动全局轮询。 */
export function subscribeUserQuestions(listener: () => void): () => void {
    listeners.add(listener)
    ensurePolling()
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stopPolling()
    }
}

/** 当前全部挂起问询（稳定引用）。 */
export function getUserQuestionsSnapshot(): readonly AskRequest[] {
    return snapshot
}

/**
 * 页面回报「本页有回合在跑」（2026-11-14 用户口径：与审批轮询同款门禁）。
 * - `true`：快拍轮询，并唤醒已停止的循环（立即补拍一拍）；
 * - `false`：若也没有挂起问询，循环在下一拍判停，空闲期零后台请求。
 * 页面卸载 / 回合结束时务必回报 `false`（建议在 effect cleanup 里做）。
 */
export function setUserQuestionWorking(working: boolean): void {
    const next = working === true
    if (workingHint === next) return
    workingHint = next
    if (next) ensurePolling()
}

/** 页面订阅入口：返回全量列表，再用 {@link pickUserQuestion} 按会话挑一条。 */
export function useUserQuestions(): readonly AskRequest[] {
    return useSyncExternalStore(subscribeUserQuestions, getUserQuestionsSnapshot, getUserQuestionsSnapshot)
}

/** 从列表里挑出归属这些 scope 的第一条；scopes 里带上 'global' 可兜底显示本地请求。 */
export function pickUserQuestion(
    list: readonly AskRequest[],
    scopes: readonly (string | null | undefined)[],
): AskRequest | null {
    const set = new Set(scopes.filter((s): s is string => typeof s === 'string' && s !== ''))
    if (set.size === 0) return null
    return list.find((r) => r.sessionId !== undefined && set.has(r.sessionId)) ?? null
}

function removeLocal(id: string): LocalEntry | undefined {
    const idx = localRows.findIndex((e) => e.req.id === id)
    if (idx < 0) return undefined
    const [entry] = localRows.splice(idx, 1)
    if (entry !== undefined) clearTimeout(entry.timer)
    rebuild()
    return entry
}

/** 提交答案。本地请求 resolve Promise；RPC 请求调 respond 并乐观移除。 */
export async function submitUserQuestion(
    id: string,
    answer: AskAnswer,
    sessionId?: string,
): Promise<AskRespondResult> {
    const local = removeLocal(id)
    if (local !== undefined) {
        local.resolve(answer)
        return { ok: true, consumed: true }
    }
    try {
        const res = await getRpc().userQuestionRespond(id, answer, sessionId)
        if (res.ok) {
            rpcRows = rpcRows.filter((r) => r.id !== id)
            rebuild()
        }
        return res
    } catch (err) {
        return {
            ok: false,
            consumed: false,
            reason: 'bad-args',
            error: err instanceof Error ? err.message : '提交答案失败，请重试',
        }
    }
}

/** 跳过 / 稍后。RPC 侧 answer=null 即按「跳过」settle，模型拿到空答案继续。 */
export async function skipUserQuestion(id: string, sessionId?: string): Promise<AskRespondResult> {
    const local = removeLocal(id)
    if (local !== undefined) {
        local.resolve(null)
        return { ok: true, consumed: true }
    }
    try {
        const res = await getRpc().userQuestionRespond(id, null, sessionId)
        if (res.ok) {
            rpcRows = rpcRows.filter((r) => r.id !== id)
            rebuild()
        }
        return res
    } catch (err) {
        return {
            ok: false,
            consumed: false,
            reason: 'bad-args',
            error: err instanceof Error ? err.message : '跳过失败，请重试',
        }
    }
}

/**
 * 不经过后端、直接弹一条问询并返回 Promise<答案>。
 * `null` = 用户跳过或超时。建议显式传 `scope`（当前会话 id / teamId），
 * 避免多个页面都把 `'global'` 请求显示出来。
 */
export function requestAsk(input: AskRequestInput): Promise<AskAnswer | null> {
    const id = `local-uq-${Date.now().toString(36)}-${++localSeq}`
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const req: AskRequest = {
        id,
        sessionId: input.scope ?? 'global',
        questions: input.questions,
        expiresAt: input.expiresAt ?? Date.now() + timeoutMs,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
    }
    return new Promise<AskAnswer | null>((resolve) => {
        const t = setTimeout(() => {
            removeLocal(id)
            resolve(null)
        }, timeoutMs)
        localRows.push({ req, resolve, timer: t })
        rebuild()
    })
}

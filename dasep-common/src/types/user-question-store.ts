/**
 * 进程内「模型问询」共享 store（dasep-common / types，同进程单例）。
 *
 * 与 `approval-store.ts` 完全同款的三方关系：
 *   - `dasep-desktop/host/dasep-user-questions.ts`（DSH 进程 answerer）写 pending；
 *   - `dasep-core/src/tools/dasep-tools-controller.ts`（DSH 进程 RPC）读 / settle；
 *   - 前端只经 RPC 观察，不直接持有状态。
 *
 * 为什么必须是同进程单例：answerer 拿到的 `Promise` 要由前端的 respond RPC 来 resolve，
 * 两者若不在同一进程（浏览器 realm ≠ DSH Node），Promise 永远悬着，模型会一直卡住。
 *
 * 超时策略：到点按「跳过」settle（每题给空 selected + 说明 custom），模型拿到答案继续，
 * **不抛错**。理由：问询是「问一句」，不是「等授权」，人没答复不该让整轮任务失败。
 * signal abort（用户停止 / 会话取消）同样按跳过 settle。
 */

import {
    USER_QUESTION_HEADLESS_TIMEOUT_MS,
    USER_QUESTION_TIMEOUT_MS,
    type UserQuestionAnswer,
    type UserQuestionAskView,
    type UserQuestionItem,
    type UserQuestionRespondResult,
} from './user-question.ts'

interface PendingEntry {
    view: UserQuestionAskView
    settle: (answer: UserQuestionAnswer | null) => void
    timer: ReturnType<typeof setTimeout>
    onAbort?: () => void
    signal?: AbortSignal
}

const pending = new Map<string, PendingEntry>()
/** 无 UI 会话登记表（数字员工模块可 markHeadlessUserQuestionSession 登记）。 */
const headlessSessions = new Set<string>()
let seq = 0

/** 登记 / 注销「这个会话没有聊天窗」，超时窗口自动放宽到 30 分钟。 */
export function markHeadlessUserQuestionSession(sessionId: string, on = true): void {
    if (sessionId === '') return
    if (on) headlessSessions.add(sessionId)
    else headlessSessions.delete(sessionId)
}

/** 「跳过」答案：每题都留一条，模型能明确知道人没选（而不是拿到空数组猜）。 */
export function skippedUserQuestionAnswer(questions: readonly UserQuestionItem[]): UserQuestionAnswer {
    return {
        answers: questions.map((q) => ({
            id: q.id,
            selected: [],
            custom: '（用户未作答，已跳过本次询问）',
        })),
    }
}

/** 挂起一次问询，返回用户答案；null = 被中止（signal abort），由调用方决定怎么收尾。 */
export function askUserQuestion(input: {
    sessionId: string
    questions: readonly UserQuestionItem[]
    callId?: string
    signal?: AbortSignal
    timeoutMs?: number
}): Promise<UserQuestionAnswer | null> {
    const questions = [...input.questions]
    const timeoutMs =
        input.timeoutMs ??
        (headlessSessions.has(input.sessionId) ? USER_QUESTION_HEADLESS_TIMEOUT_MS : USER_QUESTION_TIMEOUT_MS)
    const id = `uq-${Date.now().toString(36)}-${++seq}`
    const askedAt = Date.now()
    const view: UserQuestionAskView = {
        id,
        sessionId: input.sessionId,
        questions,
        askedAt,
        expiresAt: askedAt + timeoutMs,
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
    }

    return new Promise<UserQuestionAnswer | null>((resolve) => {
        let done = false
        const finish = (answer: UserQuestionAnswer | null): void => {
            if (done) return
            done = true
            const entry = pending.get(id)
            if (entry !== undefined) {
                clearTimeout(entry.timer)
                if (entry.signal !== undefined && entry.onAbort !== undefined) {
                    entry.signal.removeEventListener('abort', entry.onAbort)
                }
                pending.delete(id)
            }
            resolve(answer)
        }
        const timer = setTimeout(() => finish(skippedUserQuestionAnswer(questions)), timeoutMs)
        const entry: PendingEntry = { view, settle: finish, timer }
        if (input.signal !== undefined) {
            entry.signal = input.signal
            entry.onAbort = () => finish(null)
            input.signal.addEventListener('abort', entry.onAbort, { once: true })
            // 注册前就已中止：立刻收尾，别把一条死 pending 挂上去。
            if (input.signal.aborted) {
                finish(null)
                return
            }
        }
        pending.set(id, entry)
    })
}

/** 列出挂起问询；传 sessionId 只返回该会话的。 */
export function listPendingUserQuestions(sessionId?: string): readonly UserQuestionAskView[] {
    const all = [...pending.values()].map((e) => e.view)
    return sessionId === undefined || sessionId === ''
        ? all
        : all.filter((v) => v.sessionId === sessionId)
}

/**
 * 提交答案（answer=null / skip=true = 跳过）。带 sessionId 时做归属校验：
 * 不匹配就不消费，返回 session-mismatch，防止串台答掉别的问题。
 */
export function respondUserQuestion(
    id: string,
    answer: UserQuestionAnswer | null,
    sessionId?: string,
): UserQuestionRespondResult {
    if (id === '') return { ok: false, consumed: false, reason: 'bad-args', error: '缺少参数 id' }
    const entry = pending.get(id)
    if (entry === undefined) {
        return { ok: false, consumed: false, reason: 'not-found', error: '该询问已超时或已答复' }
    }
    if (sessionId !== undefined && sessionId !== '' && entry.view.sessionId !== sessionId) {
        return { ok: false, consumed: false, reason: 'session-mismatch', error: '该询问不属于当前会话' }
    }
    entry.settle(answer ?? skippedUserQuestionAnswer(entry.view.questions))
    return { ok: true, consumed: true }
}

/**
 * 显式跳过（后端内部用）。
 * ⚠️ 名字不能叫 `skipUserQuestion`：dasep-component 的前端 store 已导出同名 API，
 * `vendor-shim.ts` 里 `export * from common` 与 `export * from component` 会撞 TS2308。
 */
export function skipPendingUserQuestion(id: string, sessionId?: string): UserQuestionRespondResult {
    return respondUserQuestion(id, null, sessionId)
}

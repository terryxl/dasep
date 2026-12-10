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
 *
 * ## ⚠️ 2026-12-09：模块级单例不可靠，已改为 globalThis 进程级真单例
 *
 * 事故：群聊「选择负责人 / 创建员工」选择框**从未弹出**，日志只有「问询超时/未作答」；
 * 同时历史上「真人点了『添加权限(Shell)』却没写库」「模型问询里选了创建员工、chooser
 * 又弹一张成员框并派给别人」都反复出现，改业务代码怎么修都不生效。
 *
 * 根因：DSH 以 `node --import tsx/esm apps/cli/src/bin.ts` 启动（host/*.ts 源码走 tsx
 * loader），而功能模块后端是 `tsc` 编译的 `dist/*.js`，由 `dasep-module-backend.ts` 经
 * `import(pathToFileURL(...))` 走原生 ESM 加载；再加 pnpm 软链 + `--preserve-symlinks`，
 * **同一个 `@dasep-ai/common` 会在同一进程里被加载成多份模块实例**。实测：
 *   `core/node_modules/@dasep-ai/common/dist/index.js` 与
 *   `backend/node_modules/@dasep-ai/common/dist/index.js` 的
 *   `listPendingUserQuestions` 引用在 preserve-symlinks 下不相等。
 * 于是本文件原先的模块级 `const pending = new Map()` 分裂成多张表：
 *   - chooser（backend dist 侧）挂的卡进 A 表，`ifIdle` 查 A 表为空 → 不短路，等满 60s 超时；
 *   - `dasep-tools`（core 侧）读 B 表恒空 → 前端轮询永远拉不到，一张卡都不弹；
 *   - `settledHooks` 分裂：模块后端注册的「确认后写权限」钩子，触发 finish 的那份实例看不到；
 *   - `lastAnswers` 分裂：`didUserChooseCreateEmployee` 读不到真人刚在模型卡里的拍板。
 *
 * 修法（本文件）：全部状态收敛到 `globalThis.__dasepUserQuestionStoreV1__` 的一个对象上。
 * 每份模块实例模块加载时都调 `state()`，拿到的都是**同一个全局对象**，与 loader 种类、
 * 软链路径、模块实例数量彻底解耦。与 `globalThis.__dasepDshStreamClient__` 防 HMR 双 mux
 * 同款口径。⚠️ dist 必须 `tsc -p` 真编 + 完整重启 DSH 才生效（三进程不共享内存）。
 *
 * 另导出 `getUserQuestionStoreDiagnostics()`（纯函数、零 node 依赖、浏览器安全）：
 * `instanceTag` 标识**模块实例**，`storeTag` 标识**全局状态对象**。两侧日志的 storeTag
 * 相同 = 单例生效；不同 = 仍有多实例分裂。用于下次现场一次性确认，不改变任何行为。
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

/**
 * 问询收口钩子（2026-12-08）：回答 / 超时 / abort 三条路径统一触发一次，业务模块据此做
 * **确定性副作用**（如「用户确认补 Shell 权限」→ 写员工能力白名单）。
 *
 * 为什么放在 store 的 `finish` 而不是 RPC 的 respond：超时是 timer 直接 finish 的，
 * 不经过 respond RPC；只在 respond 挂钩会漏掉「超时默认放行」这条链路。
 * 钩子是 fire-and-forget（内部自行 catch），绝不阻塞 Promise settle / 模型继续。
 */
export interface UserQuestionSettledEvent {
    view: UserQuestionAskView
    /** null = 会话被中止（signal abort）。 */
    answer: UserQuestionAnswer | null
    /** 超时按「跳过」settle 的标记（区别于真人点了跳过）。 */
    viaTimeout: boolean
}
type UserQuestionSettledHook = (event: UserQuestionSettledEvent) => void

/** 最近一次「用户真实作答」（超时 / 跳过不记，按 sessionId 覆盖）。 */
interface AnswerRecord {
    view: UserQuestionAskView
    answer: UserQuestionAnswer
    at: number
}

/** 全局真单例的状态面。挂 globalThis，跨模块实例 / 跨 loader 共享。 */
interface UserQuestionStoreState {
    pending: Map<string, PendingEntry>
    /** 无 UI 会话登记表（数字员工模块可 markHeadlessUserQuestionSession 登记）。 */
    headlessSessions: Set<string>
    settledHooks: Set<UserQuestionSettledHook>
    lastAnswers: Map<string, AnswerRecord>
    seq: number
    /** 全局状态对象标识：单例生效时任何实例读到的都是同一个值（诊断用）。 */
    storeTag: string
}

/** 每份模块实例的标识（诊断用：若仍有多实例分裂，各实例的 tag 不同）。 */
const INSTANCE_TAG = Math.random().toString(36).slice(2, 10)
const GLOBAL_KEY = '__dasepUserQuestionStoreV1__'

function state(): UserQuestionStoreState {
    const g = globalThis as typeof globalThis & { [GLOBAL_KEY]?: UserQuestionStoreState }
    let s = g[GLOBAL_KEY]
    if (s === undefined) {
        s = {
            pending: new Map(),
            headlessSessions: new Set(),
            settledHooks: new Set(),
            lastAnswers: new Map(),
            seq: 0,
            storeTag: Math.random().toString(36).slice(2, 10),
        }
        g[GLOBAL_KEY] = s
    }
    return s
}

/** 本模块加载时取一次全局状态对象；多份模块实例取到的是同一个对象。 */
const store = state()

/**
 * 只读诊断快照（2026-12-09）。供 DSH 侧 RPC / host 插件打 info 日志，用来确认
 * 「挂起问询的实例」与「轮询读取的实例」是否共享同一份 pending 表。
 * 纯函数、不 import 任何 node 模块，浏览器端被 bundle 到也安全。
 */
export interface UserQuestionStoreDiagnostics {
    /** 调用方所在模块实例的标识。 */
    instanceTag: string
    /** 全局状态对象标识：两侧一致 = 单例生效。 */
    storeTag: string
    pendingCount: number
    pending: readonly {
        id: string
        sessionId: string
        questionId: string
        expiresAt: number
    }[]
    hookCount: number
    lastAnswerSessions: readonly string[]
}

export function getUserQuestionStoreDiagnostics(): UserQuestionStoreDiagnostics {
    const s = state()
    return {
        instanceTag: INSTANCE_TAG,
        storeTag: s.storeTag,
        pendingCount: s.pending.size,
        pending: [...s.pending.values()].map((e) => ({
            id: e.view.id,
            sessionId: e.view.sessionId,
            questionId: e.view.questions[0]?.id ?? '',
            expiresAt: e.view.expiresAt,
        })),
        hookCount: s.settledHooks.size,
        lastAnswerSessions: [...s.lastAnswers.keys()],
    }
}

/** 注册问询收口钩子，返回注销函数（进程级单例，与 pending 同进程）。 */
export function setUserQuestionSettledHook(hook: UserQuestionSettledHook): () => void {
    store.settledHooks.add(hook)
    return () => { store.settledHooks.delete(hook) }
}

/** 该会话是否已有挂起问询（同 scope 同时只答一张卡，防两个 chooser 互相顶掉）。 */
export function hasPendingUserQuestion(sessionId: string): boolean {
    if (sessionId === '') return false
    for (const entry of store.pending.values()) {
        if (entry.view.sessionId === sessionId) return true
    }
    return false
}

/** 最近一次用户真实作答（默认 5 分钟内）；超时 / 跳过不记，避免把「没答」当成拍板。 */
export function lastUserQuestionAnswer(sessionId: string, withinMs = 5 * 60_000): AnswerRecord | null {
    const rec = store.lastAnswers.get(sessionId)
    if (rec === undefined || Date.now() - rec.at > withinMs) return null
    return rec
}

/**
 * 用户刚在问询里明确拍板「建员工 / 补岗位」吗（唯一判据，供 Lead chooser 与 task_assign 共用）。
 * 只认「人力资源」类问询 + 明确含新建/创建语义的选项，避免把别的回答误当成建人授权。
 */
export function didUserChooseCreateEmployee(sessionId: string, withinMs = 5 * 60_000): boolean {
    const rec = lastUserQuestionAnswer(sessionId, withinMs)
    if (rec === null) return false
    // 2026-12-04：模型问询常把「创建前端员工」写在**选项 label / custom**里，
    // 题干却只写「怎么安排执行人？」——只看题干会漏判，真人点了创建却没建出人。
    const aboutAssignee = rec.view.questions.some((q) =>
        /员工|岗位|人力|负责人|assignee|工程师/i.test(
            `${q.question ?? ''} ${q.header ?? ''} ${(q.options ?? []).map((o) => o.label).join(' ')} ${(q.options ?? []).map((o) => o.description ?? '').join(' ')}`,
        ))
    if (!aboutAssignee) return false
    return rec.answer.answers.some((a) =>
        a.selected.some((label) => /(新建|创建|招募|补充|补录).{0,12}(员工|岗位|同事|工程师)/.test(label))
        || /(创建|新建|补录).{0,8}(员工|岗位)/.test(a.custom ?? ''))
}

/** 登记 / 注销「这个会话没有聊天窗」，超时窗口自动放宽到 30 分钟。 */
export function markHeadlessUserQuestionSession(sessionId: string, on = true): void {
    if (sessionId === '') return
    if (on) store.headlessSessions.add(sessionId)
    else store.headlessSessions.delete(sessionId)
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
    /** true = 同会话已有挂起问询时直接返回 null（不再挂第二张卡，避免用户答了这张、那张超时）。 */
    ifIdle?: boolean
}): Promise<UserQuestionAnswer | null> {
    if (input.ifIdle === true && hasPendingUserQuestion(input.sessionId)) {
        return Promise.resolve(null)
    }
    const questions = [...input.questions]
    const timeoutMs =
        input.timeoutMs ??
        (store.headlessSessions.has(input.sessionId) ? USER_QUESTION_HEADLESS_TIMEOUT_MS : USER_QUESTION_TIMEOUT_MS)
    const id = `uq-${Date.now().toString(36)}-${++store.seq}`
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
        const finish = (answer: UserQuestionAnswer | null, viaTimeout = false): void => {
            if (done) return
            done = true
            const entry = store.pending.get(id)
            if (entry !== undefined) {
                clearTimeout(entry.timer)
                if (entry.signal !== undefined && entry.onAbort !== undefined) {
                    entry.signal.removeEventListener('abort', entry.onAbort)
                }
                store.pending.delete(id)
            }
            // 业务钩子 fire-and-forget：同步派发、各自 catch，绝不阻塞 settle / 模型继续。
            for (const hook of store.settledHooks) {
                try {
                    hook({ view, answer, viaTimeout })
                } catch {
                    // 钩子异常不影响问询本身（与 approval/user-question 的 best-effort 口径一致）。
                }
            }
            resolve(answer)
        }
        const timer = setTimeout(() => finish(skippedUserQuestionAnswer(questions), true), timeoutMs)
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
        store.pending.set(id, entry)
    })
}

/** 列出挂起问询；传 sessionId 只返回该会话的。 */
export function listPendingUserQuestions(sessionId?: string): readonly UserQuestionAskView[] {
    const all = [...store.pending.values()].map((e) => e.view)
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
    const entry = store.pending.get(id)
    if (entry === undefined) {
        return { ok: false, consumed: false, reason: 'not-found', error: '该询问已超时或已答复' }
    }
    if (sessionId !== undefined && sessionId !== '' && entry.view.sessionId !== sessionId) {
        return { ok: false, consumed: false, reason: 'session-mismatch', error: '该询问不属于当前会话' }
    }
    // 只有真实作答才记：超时 settle 进来的是 skippedUserQuestionAnswer（selected 全空），
    // 不能被后续工具当成「用户已经拍板」而跳过确认。
    if (answer !== null && answer.answers.some((a) => a.selected.length > 0)) {
        store.lastAnswers.set(entry.view.sessionId, { view: entry.view, answer, at: Date.now() })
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

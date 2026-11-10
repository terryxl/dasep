/**
 * 「模型任务中途询问确认」契约 —— vendor 只读，dasep 侧自己镜像的一套形状。
 *
 * ## 链路
 *
 * vendor `packages/interaction/tool-ask-user` 的 `ask_user_question` 工具
 *   → `UserQuestionService.ask()` 发 `user-questions/request` waterfall（agent scope）
 *   → `dasep-desktop/host/dasep-user-questions.ts` 注册 answerer 接管，挂进
 *     同进程 pending 表（见 `user-question-store.ts`）
 *   → 前端轮询 `dasep/user-question/pending`，在输入框上整块覆盖弹层
 *   → 用户选选项 / 自由输入 / 跳过 → `dasep/user-question/respond` settle
 *   → answerer 把 `UserQuestionAnswer` 返回瀑布，工具拿到结果，模型继续。
 *
 * 与 `approval-store` 是两套东西：那个只回 `allowed-once | rejected`（授权），
 * 这个回的是结构化选项答案（多选 / 自定义文本 / 跳过），别混用。
 *
 * ⚠️ 本文件只有类型与常量（零 runtime 依赖），前端一律 `import type`，不要值导入
 * `@dasep-ai/common`（其 dist 含 node 内置模块，会把 Vite 打包带崩）。
 */

/** 一个问题里的候选项。 */
export interface UserQuestionOption {
    /** 选项正文（也是回传时的 selected 值）。 */
    label: string
    /** 选项补充说明（渲染在正文下方的小字）。 */
    description?: string
}

/** 一道题。字段名对齐 vendor `AskUserQuestionItem`（把 multi_select 归一成 multiSelect）。 */
export interface UserQuestionItem {
    id: string
    question: string
    /** 短标题 / 分组标签。 */
    header?: string
    /** 题干补充说明（可长文本）。 */
    detail?: string
    options?: UserQuestionOption[]
    /** 是否允许多选，默认单选。 */
    multiSelect?: boolean
}

/** 一道题的答案。单选时 selected 为空、答案放 custom；多选时两者可并存。 */
export interface UserQuestionAnswerItem {
    id: string
    selected: string[]
    /** 自由输入的「其他」答案。 */
    custom?: string
}

/** 一次问询的完整答案（返回给水瀑布的 payload）。 */
export interface UserQuestionAnswer {
    answers: UserQuestionAnswerItem[]
}

/** 前端轮询拿到的挂起问询（展示用，不含 settle 回调）。 */
export interface UserQuestionAskView {
    /** 挂起 id（respond 时回传）。 */
    id: string
    /** 归属会话（DSH agent.id）；无 UI 上下文时为 'global'。 */
    sessionId: string
    /** 本次工具调用的 callId（有则带上，便于日志 / 锚定）。 */
    callId?: string
    questions: UserQuestionItem[]
    /** 发起时刻（epoch ms）。 */
    askedAt: number
    /** 失效时刻（epoch ms），前端据此算倒计时。 */
    expiresAt: number
}

/** `user-question/pending` 入参；省略 sessionId = 全部会话。 */
export interface UserQuestionPendingArgs {
    sessionId?: string
}

/** `user-question/respond` 入参。answer 与 skip 二选一；都不给视为跳过。 */
export interface UserQuestionRespondArgs {
    id: string
    answer?: UserQuestionAnswer
    skip?: boolean
    /** 回应方所属会话：带了就做归属校验，防 A 会话答掉 B 会话的问题。 */
    sessionId?: string
}

export interface UserQuestionRespondResult {
    ok: boolean
    consumed: boolean
    reason?: 'not-found' | 'session-mismatch' | 'bad-args' | 'expired'
    error?: string
}

/** 有聊天窗的会话：5 分钟没人答就按「跳过」放行，不让模型永久挂起。 */
export const USER_QUESTION_TIMEOUT_MS = 5 * 60_000

/** 无 UI 会话（数字员工后台任务）给 30 分钟，人需要时间发现。 */
export const USER_QUESTION_HEADLESS_TIMEOUT_MS = 30 * 60_000

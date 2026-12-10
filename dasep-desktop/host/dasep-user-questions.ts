/**
 * dasep-user-questions —— DSH 进程侧的「模型中途问询 answerer」（cordis 插件，薄层）。
 *
 * vendor 的 `ask_user_question` 工具会调 `UserQuestionService.ask()`，后者在 agent scope 上发
 * `user-questions/request` waterfall。DSH 自带 web 前端靠 `ctx.remote.$on` 应答，而 dasep 是
 * 自研前端（HTTP RPC + session/follow），没有那条 remote 通道 —— 不注册 answerer 时工具会
 * 直接吃 `NO_PROVIDER` 报错，模型永远问不出问题。
 *
 * 本插件就是那个缺失的 answerer，链路与 `dasep-approval` 完全对称：
 *   模型调 ask_user_question → 本插件收 waterfall → `askUserQuestion()` 挂进同进程 pending 表
 *   → 前端轮询 `dasep/user-question/pending` 拿到 → 输入框整块覆盖弹层（QuestionOverlay）
 *   → 用户选 / 输入 / 跳过 → `dasep/user-question/respond` settle
 *   → 本插件把 `UserQuestionAnswer` 返回瀑布 → 工具拿到结果 → 模型继续。
 *
 * ## 为什么挂 DASEP_HOST_PLUGINS
 *
 * waterfall 的 carrier 是 agent scope（`scopeTarget(agent, agent)`），必须与 agent 循环同进程；
 * pending 表是「同进程单例」，也要和 `dasep-tools`（RPC 控制器）同进程。故与
 * dasep-approval / dasep-skill-guard 同款，由 scripts/dev-all.js 插进 profile
 * cordis.patch.yml 的 insert 块，跑 `node scripts/dev-all.js --ensure-dsh-env` 即可热重载。
 *
 * ## 依赖口径
 *
 * 只 import dasep-common（以包名引用，DSH 以 file:// 加载源码时经 node_modules 软链解析），
 * 不 import 任何 @deepseek-ai 运行时包；waterfall 的 listener 签名按最小结构化断言取用。
 * vendor 全程只读，这里不 patch、不 fork。
 *
 * ## 兜底语义
 *
 * - 拿不到 agent.id（无 UI 上下文）→ sessionId 记 `'global'`，前端全局兜底能显示；
 * - questions 为空 / 结构不合法 → `next()` 让位给下游（不吞掉请求）；
 * - signal abort（用户停止会话）→ pending 被 settle 成 null → 返回「跳过」答案，不让模型卡死；
 * - 超时由 pending 表兜底（5 分钟 / 无 UI 会话 30 分钟），同样按跳过放行。
 */
import {
    askUserQuestion,
    getDefaultLogger,
    getUserQuestionStoreDiagnostics,
    skippedUserQuestionAnswer,
    type UserQuestionAnswer,
    type UserQuestionItem,
    type UserQuestionOption,
} from '@dasep-ai/common'

export const name = 'dasep-user-questions'

/** 惰性取用（apply 顶层解析会缓存住 console 兜底；ctx.dasepLogger 在 DSH 从未 provide）。 */
const log = () => getDefaultLogger('dasep-user-questions')

/** vendor 侧字段是 `multi_select`，这里归一成 dasep 契约的 `multiSelect`。 */
function normalizeQuestions(raw: unknown): UserQuestionItem[] {
    if (!Array.isArray(raw)) return []
    const out: UserQuestionItem[] = []
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue
        const q = item as Record<string, unknown>
        if (typeof q.question !== 'string' || q.question.trim() === '') continue
        const options: UserQuestionOption[] | undefined = Array.isArray(q.options)
            ? q.options
                .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null)
                .filter((o) => typeof o.label === 'string' && (o.label as string) !== '')
                .map((o) => ({
                    label: o.label as string,
                    ...(typeof o.description === 'string' ? { description: o.description } : {}),
                }))
            : undefined
        const multi = q.multiSelect === true || q.multi_select === true
        out.push({
            id: typeof q.id === 'string' && q.id !== '' ? q.id : `q${out.length + 1}`,
            question: q.question,
            ...(typeof q.header === 'string' ? { header: q.header } : {}),
            ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
            ...(options !== undefined && options.length > 0 ? { options } : {}),
            ...(multi ? { multiSelect: true } : {}),
        })
    }
    return out
}

/**
 * cordis 装配入口：订阅 `user-questions/request` 瀑布并应答。
 * `ctx` 是 DSH 注入的 cordis Context，结构化断言只取用到的面（与 dasep-approval 同款）。
 */
export function apply(ctx: unknown): void {
    const c = ctx as {
        effect(fn: () => () => void, label?: string): void
        on(
            event: string,
            listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>,
            options?: { prepend?: boolean },
        ): () => void
    }

    c.effect(
        () =>
            c.on('user-questions/request', async (request, next) => {
                const req = request as {
                    questions?: unknown
                    agent?: { id?: string }
                    signal?: AbortSignal
                }
                const questions = normalizeQuestions(req?.questions)
                if (questions.length === 0) {
                    // 结构不合法 / 没有题：不接管，保持 vendor 默认行为。
                    return await next()
                }
                const sessionId =
                    typeof req?.agent?.id === 'string' && req.agent.id !== '' ? req.agent.id : 'global'
                log().info('收到模型问询，挂起等待用户答复', {
                    where: 'host/dasep-user-questions.ts#user-questions/request',
                    fields: {
                        sessionId,
                        questionCount: questions.length,
                        optionCount: questions.reduce((n, q) => n + (q.options?.length ?? 0), 0),
                    },
                })
                // 2026-12-09：DSH 用 tsx loader 加载本 .ts 源码，与 dasep-core / 模块后端
                // 的 dist 侧可能是不同的 common 模块实例。askUserQuestion 是「同步挂卡、
                // 返回 Promise」，故先拿到 Promise 立刻取快照（此时卡还在表里），再 await；
                // 与 dasep-tools 的 pending/respond 日志对比 storeTag —— 一致即 globalThis
                // 单例生效，不一致说明仍有分裂（instanceTag 用于区分是哪份实例）。
                const answerPromise = askUserQuestion({
                    sessionId,
                    questions,
                    ...(req?.signal !== undefined ? { signal: req.signal } : {}),
                })
                log().info('模型问询挂起后的共享表快照', {
                    where: 'host/dasep-user-questions.ts#user-questions/request',
                    fields: { sessionId, diag: getUserQuestionStoreDiagnostics() },
                })
                const answer = await answerPromise
                // null = 会话被中止；仍回一个跳过答案，避免工具拿不到返回值把整轮打断。
                const settled: UserQuestionAnswer = answer ?? skippedUserQuestionAnswer(questions)
                log().info('模型问询已决，返还水瀑布', {
                    where: 'host/dasep-user-questions.ts#user-questions/request',
                    fields: { sessionId, aborted: answer === null, answerCount: settled.answers.length },
                })
                return settled
            }, { prepend: true }),
        'dasep-user-questions: answer ask_user_question via the dasep pending/respond channel',
    )
}

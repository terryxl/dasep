/**
 * 单聊「本地后台任务」通用执行器（2026-11-13）。
 *
 * 背景：一句话建团队这类轮次不进 DSH 事件流（本地拦截、零模型会话），原来回复只放前端
 * 瞬态 state；切页/刷新就整轮消失，模型报错也被吞掉。现在统一成下面这条链路：
 *
 *   start()  → 立刻 append 一条 pending 轮次（user 原话 + 「正在处理…」管家回复）→ 立即返回
 *            → **DSH 后台 fire-and-forget** 跑 handler（前端切走/刷新都不影响）
 *            → 成功 update(done, 最终回复 + result_json) / 失败 update(failed, 归一化报错)
 *   前端     → dmReplyList 轮询/重挂载读回，按 created_at 插回消息流
 *            → 用户确认或取消后 consume() 标 consumed，避免刷新后重复弹结果卡
 *
 * 与业务解耦：建团队只是 `register()` 进来的第一个 handler。新增后台任务类型只需写一个
 * `DmJobSpec`（pending 文案、错误规则、通用兜底、run），不用再碰持久化 / 异常 / 轮询。
 *
 * 铁律：**任何异常都不能吞**。handler 抛错、update 写库失败、甚至规则匹配异常都要留日志，
 * 并保证库里那条 pending 最终有个终态（否则前端会永远显示「正在生成…」）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import type { DmReply, IDmReplyStore, DmJobStatus } from '../../db/dm-reply-store.ts'
import { errorToText, normalizeJobError, type JobErrorSpec } from './errors.ts'

const log = () => getDefaultLogger('dasep-employee.dm-jobs')

/** 一次后台任务的执行结果。 */
export interface DmJobResult {
    /** 成功时写给真人的最终回复（进管家气泡）。 */
    replyText: string
    /** 成功时给前端恢复结果 UI 的 JSON（草案确认卡等）；无结果 UI 时可省略。 */
    resultJson?: string
}

export interface DmJobContext {
    jobId: string
    employeeId: string
    chatKind: 'dm' | 'task'
    taskId: string | null
    /** 真人原话，handler 的业务输入。 */
    userText: string
}

/** 一类后台任务的完整声明。 */
export interface DmJobSpec extends JobErrorSpec {
    /** 任务类型键，落库 job_kind，前端据此恢复对应结果 UI。 */
    jobKind: string
    /** 落库 intent（createTeam / …），留痕用。 */
    intent: string
    /** pending 阶段管家气泡里显示的进行中文案。 */
    pendingReplyText: string
    /** 真正干活的函数；抛任何异常都由框架归一化成管家回复。 */
    run: (ctx: DmJobContext) => Promise<DmJobResult>
}

export interface DmJobStartInput {
    employeeId: string
    chatKind?: 'dm' | 'task'
    taskId?: string
    jobKind: string
    userText: string
}

export interface IDmJobRunner {
    /** 注册一类任务；同名重复注册覆盖（便于模块热装配）。 */
    register(spec: DmJobSpec): void
    /** 启动一个后台任务：同步落 pending 行后立刻返回，不等待 handler 完成。 */
    start(input: DmJobStartInput): Promise<DmReply>
    /**
     * 前端回写任务状态（通用）：确认 / 取消 → consumed + 清结果；结果 UI 里的提交失败
     * → failed + 保留结果（卡片还在，用户可重试），同时把报错写进管家气泡。
     * 任何异常都被吞成 null 并留日志，绝不因为收尾失败再炸一轮。
     */
    update(id: string, patch: {
        replyText?: string
        jobStatus?: DmJobStatus
        resultJson?: string | null
        errorDetail?: string | null
    }): Promise<DmReply | null>
    /** 用户已处理结果（确认创建 / 取消）→ 标 consumed 并把气泡改成最终收尾文案。 */
    consume(id: string, replyText: string): Promise<DmReply | null>
    /**
     * DSH 启动时接管遗留 pending：进程重启后旧的 fire-and-forget 已经没了，
     * 把这些行标 failed 并写明确文案，避免前端永远转圈。
     */
    recoverPending(): Promise<number>
}

const STALE_REPLY = '上次的处理在服务重启前没有完成，已自动中止。请重新发送一次需求再试。'

export function createDmJobRunner(store: IDmReplyStore): IDmJobRunner {
    const specs = new Map<string, DmJobSpec>()

    async function start(input: DmJobStartInput): Promise<DmReply> {
        const spec = specs.get(input.jobKind)
        if (spec === undefined) {
            // 未知任务类型不能静默：也要留一条可见的管家回复，而不是让前端转圈。
            log().error('后台任务类型未注册', {
                where: 'domain/dm-jobs/runner.ts#start',
                fields: { jobKind: input.jobKind, employeeId: input.employeeId },
            })
        }
        // 2026-11-14 防重复提交（用户实报：同一业务描述连发两条，起了两个重复任务）：
        // 同员工 + 同档位 + 同类型 + 同原话的任务若仍处于 pending / done，直接复用已有行
        // 返回，不再落第二条。failed / consumed 不算 —— 失败要允许重发，结果处理完
        // （确认/取消）允许再跑一轮。查询失败不阻断主流程：宁可偶尔多跑一次也不能让任务起不来。
        try {
            const dup = await store.findLatestActiveDuplicate({
                employeeId: input.employeeId,
                chatKind: input.chatKind,
                taskId: input.taskId,
                jobKind: input.jobKind,
                userText: input.userText,
            })
            if (dup !== null) {
                log().info('重复任务已跳过（存在同参 pending/done 任务）', {
                    where: 'domain/dm-jobs/runner.ts#start.dedupe',
                    fields: { existingJobId: dup.id, existingStatus: dup.jobStatus, jobKind: input.jobKind, employeeId: input.employeeId },
                })
                return dup
            }
        } catch (err) {
            log().warn('后台任务去重查询失败（忽略并继续）', {
                where: 'domain/dm-jobs/runner.ts#start.dedupe',
                fields: { error: errorToText(err) },
            })
        }
        const row = await store.append({
            employeeId: input.employeeId,
            chatKind: input.chatKind,
            taskId: input.taskId,
            intent: spec?.intent ?? input.jobKind,
            userText: input.userText,
            replyText: spec?.pendingReplyText ?? '正在处理…',
            jobKind: input.jobKind,
            jobStatus: 'pending',
        })
        // 后台执行：不 await，DSH 进程常驻，前端切页/刷新/重挂载都不会打断这一轮。
        void execute(row, input, spec).catch((err) => {
            // execute 内部已全量兜底；这里只防「兜底本身也炸」的极端情况。
            log().error('后台任务兜底链异常', {
                where: 'domain/dm-jobs/runner.ts#start.void',
                fields: { jobId: row.id, jobKind: row.jobKind, error: errorToText(err) },
            })
        })
        return row
    }

    async function execute(row: DmReply, input: DmJobStartInput, spec: DmJobSpec | undefined): Promise<void> {
        const where = 'domain/dm-jobs/runner.ts#execute'
        const ctx: DmJobContext = {
            jobId: row.id,
            employeeId: input.employeeId,
            chatKind: row.chatKind,
            taskId: row.taskId,
            userText: input.userText,
        }
        // 未注册类型：直接给一条明确的失败回复，绝不留在 pending。
        if (spec === undefined) {
            await settleSafe(row.id, {
                replyText: '这个操作当前没有可用的处理程序，请重新发送一次；若持续出现请联系管理员。',
                jobStatus: 'failed',
                errorDetail: `[${row.jobKind}/handler-missing] no registered spec`,
            })
            return
        }
        let result: DmJobResult
        try {
            result = await spec.run(ctx)
            log().info('后台任务完成', {
                where, fields: { jobId: row.id, jobKind: row.jobKind, hasResult: result.resultJson !== undefined },
            })
        } catch (err) {
            const normalized = normalizeJobError(err, spec)
            // 原始异常只进日志与 error_detail；气泡里是给人看的明确/通用描述。
            log().error('后台任务失败', {
                where, fields: { jobId: row.id, jobKind: row.jobKind, code: normalized.code, detail: normalized.detail },
            })
            await settleSafe(row.id, {
                replyText: normalized.replyText,
                jobStatus: 'failed',
                errorDetail: normalized.detail,
            })
            return
        }
        await settleSafe(row.id, {
            replyText: result.replyText,
            jobStatus: 'done',
            resultJson: result.resultJson ?? null,
            errorDetail: null,
        })
    }

    /**
     * 回写终态。写库失败也不能让这一轮永远停在 pending：再试一次把状态改成 failed，
     * 仍失败则只记日志（前端轮询会看到 pending，此时由前端超时文案兜底）。
     */
    async function settleSafe(
        id: string,
        patch: { replyText: string; jobStatus: DmJobStatus; resultJson?: string | null; errorDetail?: string | null },
    ): Promise<void> {
        const where = 'domain/dm-jobs/runner.ts#settleSafe'
        try {
            const updated = await store.update(id, patch)
            if (updated === null) {
                log().warn('后台任务回写时记录已不存在（可能已被删除）', { where, fields: { id } })
            }
        } catch (err) {
            log().error('后台任务回写失败', {
                where, fields: { id, error: errorToText(err), patchStatus: patch.jobStatus },
            })
            try {
                await store.update(id, {
                    replyText: '处理结果写入失败，请重新发送一次需求再试。',
                    jobStatus: 'failed',
                    errorDetail: `[writeback-failed] ${errorToText(err)}`,
                })
            } catch (retryErr) {
                log().error('后台任务回写重试仍失败', {
                    where, fields: { id, error: errorToText(retryErr) },
                })
            }
        }
    }

    return {
        register(spec) { specs.set(spec.jobKind, spec) },

        start,

        async update(id, patch) {
            try {
                return await store.update(id, patch)
            } catch (err) {
                log().error('后台任务状态回写失败', {
                    where: 'domain/dm-jobs/runner.ts#update',
                    fields: { id, error: errorToText(err), patchStatus: patch.jobStatus ?? '' },
                })
                return null
            }
        },

        async consume(id, replyText) {
            try {
                return await store.update(id, {
                    replyText,
                    jobStatus: 'consumed',
                    resultJson: null,
                })
            } catch (err) {
                log().error('后台任务结果收尾失败', {
                    where: 'domain/dm-jobs/runner.ts#consume',
                    fields: { id, error: errorToText(err) },
                })
                return null
            }
        },

        async recoverPending() {
            let pending: DmReply[]
            try {
                pending = await store.listPending()
            } catch (err) {
                log().warn('接管遗留任务失败（不影响启动）', {
                    where: 'domain/dm-jobs/runner.ts#recoverPending',
                    fields: { error: errorToText(err) },
                })
                return 0
            }
            let recovered = 0
            for (const row of pending) {
                try {
                    await store.update(row.id, {
                        replyText: STALE_REPLY,
                        jobStatus: 'failed',
                        resultJson: null,
                        errorDetail: `[${row.jobKind}/interrupted] DSH restarted while pending`,
                    })
                    recovered += 1
                } catch (err) {
                    log().warn('遗留任务标记失败', {
                        where: 'domain/dm-jobs/runner.ts#recoverPending.item',
                        fields: { id: row.id, error: errorToText(err) },
                    })
                }
            }
            if (recovered > 0) {
                log().info('遗留 pending 任务已接管为失败终态', {
                    where: 'domain/dm-jobs/runner.ts#recoverPending',
                    fields: { recovered },
                })
            }
            return recovered
        },
    }
}

/**
 * 本地后台任务 · 统一异常归一化（2026-11-13）。
 *
 * 口径（用户明确要求）：
 *   - **所有**异常都要被捕捉，且输出成「管家回复气泡」里的一段人话，绝不静默、绝不丢轮次；
 *   - 能识别的错误给**明确描述**（告诉用户发生了什么、接下来能做什么）；
 *   - 没识别到的错误给**通用描述**，并把原始异常写进 error_detail / 日志供排查，
 *     不把 stack、模型黑话、`aborted` 这类技术细节糊到用户脸上。
 *
 * 本文件不依赖任何具体业务：规则由各 handler 以 `KnownErrorRule` 注入，框架只负责
 * 「按顺序匹配 → 命中给明确文案 → 全不命中给通用文案」。以后新增后台任务类型照抄即可。
 */
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.dm-jobs')

/** 一条可识别错误的规则：命中 test 就用 message 作为管家回复。 */
export interface KnownErrorRule {
    /** 匹配原始异常文本（大小写不敏感时自行在正则里加 i）。 */
    test: RegExp
    /**
     * 给真人看的明确描述：说明发生了什么 + 可执行的下一步。
     * 2026-11-26：允许传函数，按原始异常现场拼文案（如把模型透出的失败原因带出来），
     * 静态字符串照旧可用，完全向后兼容。
     */
    message: string | ((raw: string) => string)
    /** 留痕用的稳定错误码（写 error_detail / 日志，不展示）。 */
    code: string
}

export interface JobErrorSpec {
    /** 任务类型的技术名（team-draft / …），只进日志。 */
    jobKind: string
    /** 这类任务失败时的通用兜底文案（未命中任何规则时使用）。 */
    genericMessage: string
    /** 按声明顺序匹配；越具体的规则放前面。 */
    known: readonly KnownErrorRule[]
}

export interface NormalizedJobError {
    /** 写进管家回复气泡的人话。 */
    replyText: string
    /** 写进 error_detail / 日志的排查信息。 */
    detail: string
    code: string
}

/** 把任意抛出来的值收敛成一段可读的原始文本（Error / 字符串 / 对象都兜住）。 */
export function errorToText(err: unknown): string {
    if (err instanceof Error) return err.message || err.name
    if (typeof err === 'string') return err
    try {
        return JSON.stringify(err)
    } catch {
        return String(err)
    }
}

/**
 * 归一化异常：**永不抛错**。即使规则匹配过程本身出错，也返回通用文案。
 */
export function normalizeJobError(err: unknown, spec: JobErrorSpec): NormalizedJobError {
    const raw = errorToText(err)
    try {
        for (const rule of spec.known) {
            if (rule.test.test(raw)) {
                const replyText = typeof rule.message === 'function'
                    ? rule.message(raw)
                    : rule.message
                return {
                    replyText,
                    detail: `[${spec.jobKind}/${rule.code}] ${raw}`,
                    code: rule.code,
                }
            }
        }
    } catch (ruleErr) {
        log().warn('后台任务错误规则匹配异常（按通用文案兜底）', {
            where: 'domain/dm-jobs/errors.ts#normalizeJobError',
            fields: { jobKind: spec.jobKind, ruleError: errorToText(ruleErr) },
        })
    }
    return {
        replyText: spec.genericMessage,
        detail: `[${spec.jobKind}/unknown] ${raw}`,
        code: 'unknown',
    }
}

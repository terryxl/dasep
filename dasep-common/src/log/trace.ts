/**
 * 函数级追踪助手（dasep-common / log）——「入口 / 出口 / 关键步骤 / throw 前」统一落日志。
 *
 * ## 为什么需要它
 *
 * 用户诉求：「函数入口出口关键步骤、错误信息都需要捕捉保存到日志文件；日志信息需要
 * 包含操作、所在文件类方法；所有 throw 之前都打印日志包括调用栈信息」。
 *
 * 若每个函数手写 `logger.info('...')`，一是样板冗长、二是「文件/类/方法」这类定位信息
 * 容易写错写漏。本模块把定位信息抽象成 {@link LogWhere}，由 {@link whereLabel} 统一
 * 渲染成 `file#Cls.fn()`，入口 / 出口 / 异常三行格式一致，检索「某个方法都干了什么」
 * 直接按 label 过滤即可。
 *
 * ## 纯逻辑、零 IO
 *
 * 只做字符串整理 + 调 `ILogger`，不 new 文件句柄、不直连 storage（log.zh.md §3 分层）。
 * `logger` 为 undefined（单测 / 未装配）时全部降级为 no-op —— 调用方不必判空。
 *
 * ## 等级约定
 *
 * - 入口 / 出口 = `debug`（调用频繁，默认 info 阈值下不刷屏；排查时把 level 调到 debug）
 * - 关键步骤 = `info`
 * - 抛错前 / 异常 = `error`（带 stack，且 error 是 bypass 级：无视阈值强制落盘）
 */

import type { ILogger } from './log.types.ts'

/** 代码定位：文件 + 可选类 + 方法。`file` 用仓库内相对路径，便于全局检索。 */
export interface LogWhere {
    /** 所在文件（如 `host/init.ts` / `settings/ModelSettings.tsx`）。 */
    file: string
    /** 可选类名 / 组件名。 */
    cls?: string
    /** 方法 / 函数名。 */
    fn: string
}

/** 渲染定位标签：`file#Cls.fn()` 或 `file#fn()`。 */
export function whereLabel(w: LogWhere): string {
    return w.cls ? `${w.file}#${w.cls}.${w.fn}()` : `${w.file}#${w.fn}()`
}

/** 记录函数入口（debug）。 */
export function logEnter(
    logger: ILogger | undefined,
    where: LogWhere,
    fields?: Record<string, unknown>,
): void {
    logger?.debug(`→ 进入 ${whereLabel(where)}`, fields)
}

/** 记录函数出口（debug，含耗时 ms）。 */
export function logExit(
    logger: ILogger | undefined,
    where: LogWhere,
    startedAt: number,
    fields?: Record<string, unknown>,
    clock: () => number = Date.now,
): void {
    logger?.debug(`← 离开 ${whereLabel(where)}（${clock() - startedAt}ms）`, fields)
}

/** 记录关键步骤（info）。`step` 写成人读短语，如「凭据已落位」。 */
export function logStep(
    logger: ILogger | undefined,
    where: LogWhere,
    step: string,
    fields?: Record<string, unknown>,
): void {
    logger?.info(`· ${whereLabel(where)} ${step}`, fields)
}

/** 异常 / 失败（error，带 stack）。供 catch 分支统一调用。 */
export function logCatch(
    logger: ILogger | undefined,
    where: LogWhere,
    error: unknown,
    fields?: Record<string, unknown>,
): void {
    logger?.error(`✗ ${whereLabel(where)} 失败：${errText(error)}`, { ...fields, stack: stackOf(error) })
}

/**
 * **throw 之前先落日志**（含调用栈），再抛出。
 *
 * 用法：`throw loggedThrow(logger, WHERE, '参数缺失', { cause })` 或单独
 * `loggedThrow(logger, WHERE, '...')`（返回 never，无需 `return`）。
 */
export function loggedThrow(
    logger: ILogger | undefined,
    where: LogWhere,
    message: string,
    opts: { cause?: unknown; fields?: Record<string, unknown> } = {},
): never {
    const error = new Error(message)
    if (opts.cause !== undefined) (error as { cause?: unknown }).cause = opts.cause
    logger?.error(`✗ ${whereLabel(where)} 抛错：${message}`, {
        ...opts.fields,
        ...(opts.cause !== undefined ? { cause: errText(opts.cause) } : {}),
        stack: error.stack ?? `${error.name}: ${error.message}`,
    })
    throw error
}

/**
 * 包裹一次调用，自动记录入口 / 出口 / 异常（异常记录后**原样重抛**，不吞）。
 *
 * ```ts
 * const r = await traceCall(logger, { file: 'host/init.ts', fn: 'initSession' }, () => doWork())
 * ```
 */
export async function traceCall<T>(
    logger: ILogger | undefined,
    where: LogWhere,
    body: () => Promise<T> | T,
    fields?: Record<string, unknown>,
): Promise<T> {
    const startedAt = Date.now()
    logEnter(logger, where, fields)
    try {
        const value = await body()
        logExit(logger, where, startedAt, fields)
        return value
    } catch (error) {
        logCatch(logger, where, error, fields)
        throw error
    }
}

/** 错误 → 一行文本（带 stack 优先）。 */
export function errText(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error)
}

/** 错误堆栈字符串（非 Error 时回退字符串化）。 */
function stackOf(error: unknown): string {
    return error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)
}

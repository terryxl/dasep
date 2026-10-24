/**
 * 自动化执行器 —— `automation-runner.ts`
 *
 * 执行方式（复用 dasep 现有 LLM 调用模式，与 `host/dasep-meta.ts` 的翻译/摘要同源）：
 * 一次调 DSH `llm.stream({provider, model, system, messages, signal})` 跑 `automation.prompt`，
 * 收集 `text-delta` 作为执行结果。不新建独立线程（Node 事件循环 + 流式本就异步）。
 *
 * 落库闭环：先写 `dasep_automation_run`（running）→ 执行 → 收尾更新 run（success/error，
 * 含 output/error/durationMs）→ `recordRun` 更新 automation（status/runCount/lastRunAt/lastError）。
 *
 * 长任务承载：可选用 DSH `ctx.jobs` 注册（由装配侧注入）；本文件内提供运行中注册表
 * （runId → AbortController）以支持「立即运行/停止」。
 */

import type { AutomationStore } from './automation-store.js'
import type { Automation, AutomationRun, RunTriggerType } from './automation.types.js'

/** `llm.stream` 的最小形态（与 `host/dasep-meta.ts` 的 `LlmLike` 一致，不依赖 DSH vendor 类型）。 */
export interface LlmStreamLike {
    stream(options: {
        provider: string
        model: string
        system?: string
        messages: readonly unknown[]
        maxTokens?: number
        signal?: AbortSignal
    }): AsyncIterable<unknown>
}

/** runner 依赖：store + llm + 模型回落解析。 */
export interface AutomationRunnerDeps {
    store: AutomationStore
    llm: LlmStreamLike
    /** 未显式传 provider/model 时的回落：返回 undefined 表示无可用模型。 */
    resolveModel(automation: Automation): { provider: string; model: string } | undefined
}

/** 执行触发参数。 */
export interface ExecuteOptions {
    triggerType: RunTriggerType
    /** 显式指定的模型（前端 getModelSelection 传入）；缺省回落 deps.resolveModel。 */
    provider?: string
    model?: string
    /** 运行中注册表（装配侧传入以支持「立即运行/停止」）。 */
    registry?: RunningRegistry
    /** 外部停止信号（可选，优先级低于 registry 生成的信号）。 */
    signal?: AbortSignal
}

/** 收集 llm stream 的正文文本（`text-delta`）；空结果抛错（同翻译/摘要语义）。 */
async function collectText(stream: AsyncIterable<unknown>, what: string): Promise<string> {
    let text = ''
    for await (const chunk of stream) {
        const c = chunk as { type?: string; text?: string }
        if (c.type === 'text-delta' && typeof c.text === 'string') text += c.text
    }
    if (text.trim() === '') throw new Error(`模型没有返回${what}`)
    return text
}

/**
 * 执行一次自动化。
 * - 写 running run → 调 llm 跑 prompt → 收尾更新 run + automation。
 * - 成功/失败都不向上抛：结果以返回的 `AutomationRun` 表达（status 区分）。
 */
export async function executeAutomation(
    deps: AutomationRunnerDeps,
    automation: Automation,
    opts: ExecuteOptions,
): Promise<AutomationRun> {
    const startedAt = Date.now()
    // 先建 running 记录（执行历史里能即时看到「正在运行」）。
    const run = await deps.store.createRun(automation.automationId, {
        triggerType: opts.triggerType,
        status: 'running',
        startedAt,
    })
    // 登记运行中任务（支持停止）；收尾时 release。
    const controller = opts.registry?.track(run.runId)

    const finish = async (patch: {
        status: 'success' | 'error'
        finishedAt: number
        durationMs: number
        output?: string
        error?: string
    }): Promise<AutomationRun> => {
        await deps.store.updateRun(run.runId, {
            status: patch.status,
            finishedAt: patch.finishedAt,
            durationMs: patch.durationMs,
            ...(patch.output !== undefined ? { output: patch.output } : {}),
            ...(patch.error !== undefined ? { error: patch.error } : {}),
        })
        await deps.store.recordRun(automation.automationId, {
            status: patch.status === 'success' ? 'idle' : 'error',
            lastRunAt: patch.finishedAt,
            ...(patch.status === 'error'
                ? { lastError: patch.error ?? '执行失败' }
                : { lastError: '' }),
        })
        return (await deps.store.getRun(run.runId)) as AutomationRun
    }

    try {
        const route =
            opts.provider !== undefined && opts.provider !== '' &&
            opts.model !== undefined && opts.model !== ''
                ? { provider: opts.provider, model: opts.model }
                : deps.resolveModel(automation)
        if (route === undefined) throw new Error('未配置可用的 LLM 模型')

        const system =
            'You are an automation executor. Follow the user-specified task precisely and ' +
            'produce the final result as plain text. Do not invent inputs the task did not give you.\n' +
            (automation.workspace ? `Working directory: ${automation.workspace}\n` : '') +
            'Output ONLY the result of executing the task.'

        const stream = deps.llm.stream({
            provider: route.provider,
            model: route.model,
            system,
            messages: [{ role: 'user', content: [{ type: 'text', text: automation.prompt }] }],
            maxTokens: 8192,
            signal: controller?.signal ?? opts.signal,
        })
        const output = await collectText(stream, '执行结果')
        const finishedAt = Date.now()
        return await finish({ status: 'success', finishedAt, durationMs: finishedAt - startedAt, output })
    } catch (error) {
        const finishedAt = Date.now()
        const message = error instanceof Error ? error.message : String(error)
        return await finish({ status: 'error', finishedAt, durationMs: finishedAt - startedAt, error: message })
    } finally {
        opts.registry?.release(run.runId)
    }
}

// ---------- 运行中注册表：支持「立即运行/停止」 ----------

/** 运行中任务的停止句柄（runId → AbortController）。 */
export interface RunningRegistry {
    /** 登记一个运行中任务；返回它用的 AbortController。 */
    track(runId: string): AbortController
    /** 停止一个运行中任务；返回是否真的存在并已请求停止。 */
    cancel(runId: string, reason?: string): boolean
    /** 释放登记（收尾后调用，防止泄漏）。 */
    release(runId: string): void
}

/** 进程内运行中任务注册表。 */
export function createRunningRegistry(): RunningRegistry {
    const controllers = new Map<string, AbortController>()
    return {
        track(runId) {
            const controller = new AbortController()
            controllers.set(runId, controller)
            return controller
        },
        cancel(runId) {
            const controller = controllers.get(runId)
            if (controller === undefined) return false
            controller.abort()
            return true
        },
        release(runId) {
            controllers.delete(runId)
        },
    }
}

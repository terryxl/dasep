/**
 * 自动化执行器 —— `automation-runner.ts`
 *
 * 执行方式（复用 dasep 现有 LLM 调用模式，与 `host/dasep-meta.ts` 的翻译/摘要同源）：
 * 一次调 DSH `llm.stream({provider, model, system, messages, signal})` 跑 `automation.prompt`，
 * 让模型输出**结构化动作序列**（JSON `{"actions":[...]}`），随后 runner 在**工作空间护栏内**
 * 真实执行这些动作（追加/写文件/建目录/读文件/列目录）——任务真正落地到磁盘，
 * 而不是把模型输出的代码当文本结果。
 *
 * 护栏（权限矩阵）：
 * - 动作白名单：append_file / write_file / mkdir / read_file / list_dir（不做任意命令执行）；
 * - 路径越界拦截：path 解析后必须落在工作空间（或授权目录）内，否则该动作失败并记录；
 * - 支持取消（AbortSignal 在动作循环里检查）。
 *
 * 落库闭环：先写 `dasep_automation_run`（running）→ 执行 → 收尾更新 run（success/error，
 * 含 output/error/durationMs）→ `recordRun` 更新 automation（status/runCount/lastRunAt/lastError）。
 *
 * 长任务承载：可选用 DSH `ctx.jobs` 注册（由装配侧注入）；本文件内提供运行中注册表
 * （runId → AbortController）以支持「立即运行/停止」。
 */

import { getDefaultLogger } from '@dasep-ai/common'
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import type { AutomationStore } from './automation-store.js'
import type { Automation, AutomationRun, RunTriggerType } from './automation.types.js'

/** 进程级默认 logger（执行开始/结束/失败都要留痕，scope 独立便于日志检索）。 */
const log = () => getDefaultLogger('dasep-automation-runner')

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

// ---------- 真实工具执行（A-lite：结构化动作 + 工作空间护栏） ----------

/** 白名单动作。 */
const ACTION_OPS = ['append_file', 'write_file', 'mkdir', 'read_file', 'list_dir'] as const

/** 模型输出的单个动作（宽松读，执行时再校验）。 */
interface ExecAction {
    op?: unknown
    path?: unknown
    content?: unknown
}

/** 单个动作的执行结果。 */
interface ActionResult {
    op: string
    path: string
    ok: boolean
    detail: string
}

/** 解析模型输出里的动作序列：优先整段 JSON，其次截取首尾 `{…}`；解析不出返回 null。 */
function parseActions(raw: string): ExecAction[] | null {
    const tryParse = (s: string): ExecAction[] | null => {
        try {
            const obj = JSON.parse(s) as { actions?: unknown }
            if (obj && Array.isArray(obj.actions)) return obj.actions as ExecAction[]
        } catch {
            /* 解析失败继续尝试 */
        }
        return null
    }
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    const direct = tryParse(cleaned)
    if (direct !== null) return direct
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) {
        const sliced = tryParse(raw.slice(start, end + 1))
        if (sliced !== null) return sliced
    }
    return null
}

/**
 * 路径护栏：把动作里的 path 解析成工作空间内的绝对路径。
 * 相对路径基于工作空间；绝对路径必须落在工作空间内（Windows 大小写不敏感）。
 * 越界抛错。
 */
function resolveInside(base: string, p: string): string {
    const absBase = resolve(base)
    const absTarget = isAbsolute(p) ? resolve(p) : resolve(absBase, p)
    const normBase = absBase.toLowerCase()
    const normTarget = absTarget.toLowerCase()
    if (normTarget === normBase || normTarget.startsWith(normBase + sep)) return absTarget
    throw new Error(`路径越界（仅允许工作空间内）：${p}`)
}

/**
 * 按序执行动作序列；每个动作独立 try/catch（单个失败不中断后续）。
 * 每步前检查 signal：停止时中断剩余动作并标记。
 */
async function execActions(
    base: string,
    actions: readonly ExecAction[],
    signal?: AbortSignal,
): Promise<{ ok: number; failed: number; results: ActionResult[] }> {
    const results: ActionResult[] = []
    for (const a of actions) {
        if (signal?.aborted) {
            results.push({ op: String(a.op ?? '?'), path: String(a.path ?? ''), ok: false, detail: '已停止，剩余动作未执行' })
            break
        }
        const op = String(a.op ?? '')
        const pathRaw = String(a.path ?? '')
        try {
            if (!(ACTION_OPS as readonly string[]).includes(op)) throw new Error(`不支持的动作：${op}`)
            if (pathRaw === '') throw new Error('缺少 path')
            const target = resolveInside(base, pathRaw)
            switch (op) {
                case 'append_file': {
                    const content = String(a.content ?? '')
                    await mkdir(dirname(target), { recursive: true })
                    await appendFile(target, content, 'utf8')
                    results.push({ op, path: pathRaw, ok: true, detail: `追加 ${Buffer.byteLength(content)} 字节 → ${target}` })
                    break
                }
                case 'write_file': {
                    const content = String(a.content ?? '')
                    await mkdir(dirname(target), { recursive: true })
                    await writeFile(target, content, 'utf8')
                    results.push({ op, path: pathRaw, ok: true, detail: `写入 ${Buffer.byteLength(content)} 字节 → ${target}` })
                    break
                }
                case 'mkdir': {
                    await mkdir(target, { recursive: true })
                    results.push({ op, path: pathRaw, ok: true, detail: `创建目录 → ${target}` })
                    break
                }
                case 'read_file': {
                    const content = await readFile(target, 'utf8')
                    const preview = content.length > 200 ? `${content.slice(0, 200)}…` : content
                    results.push({ op, path: pathRaw, ok: true, detail: `读取 ${content.length} 字符：${preview.replace(/\n/g, '⏎')}` })
                    break
                }
                case 'list_dir': {
                    const entries = await readdir(target, { withFileTypes: true })
                    const names = entries.slice(0, 100).map((e) => e.name)
                    results.push({ op, path: pathRaw, ok: true, detail: `${entries.length} 项：${names.join(', ')}` })
                    break
                }
            }
        } catch (err) {
            results.push({ op, path: pathRaw, ok: false, detail: err instanceof Error ? err.message : String(err) })
        }
        // 关键节点：逐动作留痕（= 自动化里的「工具调用」），成功 info / 失败 warn，带操作与目标。
        const last = results[results.length - 1]
        if (last !== undefined) {
            if (last.ok) log().info('自动化动作执行', { where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#execActions', fields: { op: last.op, path: last.path, detail: last.detail } })
            else log().warn('自动化动作执行失败', { where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#execActions', fields: { op: last.op, path: last.path, detail: last.detail } })
        }
    }
    return {
        ok: results.filter((r) => r.ok).length,
        failed: results.length - results.filter((r) => r.ok).length,
        results,
    }
}

/** 执行一次自动化的主入口（先建 running run → llm → 解析动作 → 护栏执行 → 收尾）。 */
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
    // 任务行同步置 running（前端轮询列表即可感知「执行中 → 显示停止」）。
    await deps.store.setStatus(automation.automationId, 'running')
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
        // 执行结束必记日志：成功/失败都留痕（durationMs + 结果摘要）。
        const fields = {
            automationId: automation.automationId,
            runId: run.runId,
            triggerType: opts.triggerType,
            status: patch.status,
            durationMs: patch.durationMs,
            ...(patch.output !== undefined ? { outputChars: patch.output.length } : {}),
            ...(patch.error !== undefined ? { error: patch.error } : {}),
        }
        if (patch.status === 'success') {
            log().info('自动化执行结束', { where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#finish', fields })
        } else {
            log().warn('自动化执行失败', { where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#finish', fields })
        }
        return (await deps.store.getRun(run.runId)) as AutomationRun
    }

    try {
        const route =
            opts.provider !== undefined && opts.provider !== '' &&
            opts.model !== undefined && opts.model !== ''
                ? { provider: opts.provider, model: opts.model }
                : deps.resolveModel(automation)
        if (route === undefined) throw new Error('未配置可用的 LLM 模型')

        // 执行开始日志：触发方式 + 路由（排查「到点没跑 / 跑错模型」的第一现场）。
        log().info('自动化执行开始', {
            where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#executeAutomation',
            fields: {
                automationId: automation.automationId,
                runId: run.runId,
                triggerType: opts.triggerType,
                provider: route.provider,
                model: route.model,
                workspace: automation.workspace || undefined,
            },
        })

        const system =
            'You are an automation executor. Perform the user task by issuing file actions.\n' +
            'Available actions (reply with ONLY the JSON object, no prose, no code fences):\n' +
            '{"actions":[{"op":"append_file","path":"<rel path>","content":"text to append"},' +
            '{"op":"write_file","path":"<rel path>","content":"full file content"},' +
            '{"op":"mkdir","path":"<rel dir>"},' +
            '{"op":"read_file","path":"<rel path>"},' +
            '{"op":"list_dir","path":"<rel dir>"}]}\n' +
            '- append_file: append content to the file (create if missing).\n' +
            '- write_file: overwrite the file with content.\n' +
            '- mkdir: create directory (recursive).\n' +
            '- read_file / list_dir: read a file or list a directory.\n' +
            '- path MUST be a relative path under the working directory. NEVER use absolute paths.\n' +
            (automation.workspace ? `Working directory: ${automation.workspace}\n` : 'Working directory: current process directory\n') +
            'Output ONLY the JSON actions object.'

        const stream = deps.llm.stream({
            provider: route.provider,
            model: route.model,
            system,
            messages: [{ role: 'user', content: [{ type: 'text', text: automation.prompt }] }],
            maxTokens: 8192,
            signal: controller?.signal ?? opts.signal,
        })
        const raw = await collectText(stream, '执行结果')

        // 真实执行：解析模型输出的动作序列 → 工作空间护栏内逐个执行。
        const actions = parseActions(raw)
        if (actions === null || actions.length === 0) {
            const message = `模型未输出可执行动作（期望 JSON {"actions":[...]}）。原始输出：\n${raw.slice(0, 500)}`
            const finishedAt = Date.now()
            return await finish({ status: 'error', finishedAt, durationMs: finishedAt - startedAt, error: message })
        }
        const summary = await execActions(automation.workspace || process.cwd(), actions, controller?.signal ?? opts.signal)
        // 动作执行结果必记日志（真写没真写，一眼可见）。
        log().info('自动化动作执行结果', {
            where: 'dasep-modules/dasep-automation/backend/src/automation-runner.ts#executeAutomation',
            fields: { automationId: automation.automationId, runId: run.runId, ok: summary.ok, failed: summary.failed },
        })
        const output = JSON.stringify(
            { kind: 'actions', ok: summary.ok, failed: summary.failed, results: summary.results },
            null,
            2,
        )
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

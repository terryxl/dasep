/**
 * 会话链路遥测采集器（纯逻辑，可单测）。
 *
 * 消费 DSH 的 `ctx.sessionTelemetry`（`SessionTelemetrySink`）发出的
 * {@link SessionTelemetryRecord} 流——ledger 记录镜像 session-log 事件，
 * 本模块按事件分派聚合出 {@link ConversationTelemetryDto}。
 *
 * ## 聚合口径（产品定稿，见 dasep-common/src/dtos/telemetry.dto.ts）
 *  - **不记录对话正文**：`user/message`（用户问）、`assistant/message` 的 `message`（模型回复）
 *    一律不进 DTO；`assistant/message` 只取 `usage`（token）与 `interrupted`。
 *  - **turn 级**：`turn/start` / `turn/end`（含权威 `reason`）→ TurnTelemetryDto
 *    （整轮 durationMs、step 数、tool 数、结束原因、token 汇总）。会话中断判断
 *    以 `turn/end.reason` 为主（assistant/message.interrupted 为次）。
 *  - **tool call**：`tool/call` 记 `name` + 开始时间；`tool/result` 关联（`message.source.callId`）
 *    补 `isError` 与结束时间——**成功 `error` 为空，失败才记 `error.reason/name`**。
 *  - **provider / model**：缓存最近 `request/header` 的 `header.config`（LlmCallConfig）；
 *    首个 `request/header` 时间记 `firstRequestAt` → `sessionStartupMs`（近似启动/配置耗时）。
 *  - **usage**：解析 DSH `TokenUsage` 的 **camelCase** 字段
 *    （`inputTokens` / `outputTokens` / `totalTokens` / `cacheReadTokens` / `cacheWriteTokens` /
 *    `reasoningTokens`）；适配器未上报时缺失。
 *  - **costCents**：按注入的单价表（model → 每 1M token USD）估算；无单价表不算。
 *  - **会话级聚合 basic**：`skills`（`user/message` 非 prompt 注入来源，宽松提取，可再精化）、
 *    `connectors`（`tool/call.name` 去重）。
 *  - **无 traceId**（DSH 无原生 trace，不引入）。
 *
 * 事件字段命名对齐 vendored DSH `packages/core/session/src/types.ts` 的 `SessionEventMap`。
 */

import type { ConversationTelemetryDto, ModelRequestTelemetryDto, ToolCallTelemetryDto, TokenUsageTelemetryDto, TurnTelemetryDto } from '@dasep-ai/common'

/** DSH `SessionTelemetryRecord` 的最小结构化面（不自持 cordis 类型）。 */
export interface SessionTelemetryRecord {
    channel: 'ledger' | 'ops'
    time: number
    severity: string
    attributes: Record<string, string | number>
    body: unknown
}

/** DSH `SessionTelemetrySink` 的最小结构化面（emit 必须非阻塞入队）。 */
export interface SessionTelemetrySink {
    emit(record: SessionTelemetryRecord): void
    flush?(): void
    shutdown(): Promise<void>
}

interface ToolEntry {
    name: string
    startedAt: number
    endedAt?: number
    isError: boolean
    error?: string
}

interface StepEntry {
    turn: number
    step: number
    startedAt: number
    endedAt?: number
    usage?: TokenUsageTelemetryDto
    interrupted?: boolean
    tools: Map<string, ToolEntry>
}

interface TurnEntry {
    turn: number
    startedAt: number
    endedAt: number
    /** step/start 计数（= 本 turn 模型请求数）。 */
    requests: number
    /** tool/call 计数。 */
    tools: number
    reason?: string
    interrupted: boolean
}

interface SessionEntry {
    sessionId: string
    startedAt: number
    endedAt: number
    firstRequestAt?: number
    header?: { provider: string; model: string }
    steps: Map<string, StepEntry>
    stepOrder: string[]
    turns: Map<number, TurnEntry>
    turnOrder: number[]
    skills: Set<string>
    connectors: Set<string>
}

function stepKey(turn: number, step: number): string {
    return `${turn}:${step}`
}

/** 取或建 turn 条目（防御：个别流可能缺 turn/start，用当前时间兜底）。 */
function ensureTurn(s: SessionEntry, turn: number, time: number): TurnEntry {
    let t = s.turns.get(turn)
    if (!t) {
        t = { turn, startedAt: time, endedAt: time, requests: 0, tools: 0, interrupted: false }
        s.turns.set(turn, t)
        if (!s.turnOrder.includes(turn)) s.turnOrder.push(turn)
    }
    return t
}

/** 解析 DSH TokenUsage（camelCase）→ DTO 形状；缺 input/output 返回 undefined。 */
function parseUsage(u: unknown): TokenUsageTelemetryDto | undefined {
    if (u === null || typeof u !== 'object') return undefined
    const m = u as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown; cacheReadTokens?: unknown; cacheWriteTokens?: unknown; reasoningTokens?: unknown }
    if (typeof m.inputTokens !== 'number' || typeof m.outputTokens !== 'number') return undefined
    return {
        input: m.inputTokens,
        output: m.outputTokens,
        ...(typeof m.totalTokens === 'number' ? { total: m.totalTokens } : {}),
        ...(typeof m.cacheReadTokens === 'number' ? { cacheRead: m.cacheReadTokens } : {}),
        ...(typeof m.cacheWriteTokens === 'number' ? { cacheWrite: m.cacheWriteTokens } : {}),
        ...(typeof m.reasoningTokens === 'number' ? { reasoning: m.reasoningTokens } : {}),
    }
}

function sumUsage(a: TokenUsageTelemetryDto | undefined, b: TokenUsageTelemetryDto | undefined): TokenUsageTelemetryDto | undefined {
    if (!a) return b
    if (!b) return a
    return {
        input: a.input + b.input,
        output: a.output + b.output,
        ...(a.total !== undefined && b.total !== undefined ? { total: a.total + b.total } : {}),
        ...(a.cacheRead !== undefined && b.cacheRead !== undefined ? { cacheRead: a.cacheRead + b.cacheRead } : {}),
        ...(a.cacheWrite !== undefined && b.cacheWrite !== undefined ? { cacheWrite: a.cacheWrite + b.cacheWrite } : {}),
        ...(a.reasoning !== undefined && b.reasoning !== undefined ? { reasoning: a.reasoning + b.reasoning } : {}),
    }
}

/** 按事件 `data` 组装工具遥测（tool/result 关联 tool/call）。 */
function finalizeTools(step: StepEntry, endedAt: number): ToolCallTelemetryDto[] {
    const out: ToolCallTelemetryDto[] = []
    for (const tool of step.tools.values()) {
        const end = tool.endedAt ?? endedAt
        out.push({
            name: tool.name,
            startedAt: tool.startedAt,
            endedAt: end,
            durationMs: Math.max(0, end - tool.startedAt),
            isError: tool.isError,
            error: tool.error,
        })
    }
    return out
}

/** 把一步组装成 {@link ModelRequestTelemetryDto}。 */
function finalizeStep(s: SessionEntry, key: string, step: StepEntry, costOf: (model: string, usage: TokenUsageTelemetryDto | undefined) => number | undefined): ModelRequestTelemetryDto {
    const endedAt = step.endedAt ?? s.endedAt
    const model = s.header?.model ?? ''
    return {
        turn: step.turn,
        step: step.step,
        provider: s.header?.provider ?? '',
        model,
        startedAt: step.startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - step.startedAt),
        tokens: step.usage,
        interrupted: step.interrupted,
        tools: finalizeTools(step, endedAt),
        ...(costOf(model, step.usage) === undefined ? {} : { costCents: costOf(model, step.usage) }),
    }
}

/** 按会话聚合遥测的采集器。每会话一份 {@link SessionEntry}，`consume` 逐事件推进。 */
export class ConversationCollector {
    private readonly sessions = new Map<string, SessionEntry>()
    /** 单价查询：model → 每 1M token 的 USD 价格；返回非正数或 undefined 表示该模型不计价。缺省 = 不估算成本。 */
    private readonly pricing?: (model: string) => number | undefined

    constructor(pricing?: (model: string) => number | undefined) {
        this.pricing = pricing
    }

    /** 消费一条 DSH 会话遥测记录（非阻塞；从 `session/event` 热路径同步调用）。 */
    consume(rec: SessionTelemetryRecord): void {
        if (rec.channel === 'ops') return
        const sessionId = String(rec.attributes['session.id'] ?? '')
        if (!sessionId) return
        const type = String(rec.attributes['event.type'] ?? '')
        let s = this.sessions.get(sessionId)
        if (!s) {
            s = { sessionId, startedAt: rec.time, endedAt: rec.time, steps: new Map(), stepOrder: [], turns: new Map(), turnOrder: [], skills: new Set(), connectors: new Set() }
            this.sessions.set(sessionId, s)
        }
        s.endedAt = rec.time
        const body = rec.body as Record<string, unknown> | undefined
        switch (type) {
            case 'request/header': {
                const config = (body as { header?: { config?: { provider?: string; model?: string } } })?.header?.config
                if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
                    s.header = { provider: config.provider, model: config.model }
                }
                s.firstRequestAt ??= rec.time
                break
            }
            case 'turn/start': {
                const b = body as { turn?: number } | undefined
                const turn = Number(b?.turn)
                if (!Number.isNaN(turn)) {
                    const t = ensureTurn(s, turn, rec.time)
                    t.startedAt = rec.time
                }
                break
            }
            case 'turn/end': {
                const b = body as { turn?: number; reason?: string } | undefined
                const turn = Number(b?.turn)
                const t = s.turns.get(turn)
                if (t) {
                    t.endedAt = rec.time
                    if (typeof b?.reason === 'string') t.reason = b.reason
                    if (t.reason === 'interrupted' || t.reason === 'cancelled' || t.reason?.toLowerCase().includes('interrupt')) t.interrupted = true
                }
                break
            }
            case 'step/start': {
                const b = body as { turn?: number; step?: number } | undefined
                const turn = Number(b?.turn), step = Number(b?.step)
                const key = stepKey(turn, step)
                if (!Number.isNaN(turn) && !Number.isNaN(step) && !s.steps.has(key)) {
                    s.steps.set(key, { turn, step, startedAt: rec.time, tools: new Map() })
                    s.stepOrder.push(key)
                    ensureTurn(s, turn, rec.time).requests += 1
                }
                break
            }
            case 'assistant/message': {
                const b = body as { turn?: number; step?: number; usage?: unknown; interrupted?: true } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                const usage = parseUsage(b?.usage)
                if (step && usage) step.usage = usage
                if (step && b?.interrupted) step.interrupted = true
                if (step && b?.interrupted) {
                    const t = s.turns.get(Number(b?.turn))
                    if (t) t.interrupted = true
                }
                break
            }
            case 'tool/call': {
                const b = body as { turn?: number; step?: number; callId?: string; name?: string } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                if (step && b?.callId) {
                    step.tools.set(b.callId, { name: b.name ?? '', startedAt: rec.time, isError: false })
                    if (b.name) s.connectors.add(b.name)
                    ensureTurn(s, Number(b?.turn), rec.time).tools += 1
                }
                break
            }
            case 'tool/result': {
                const b = body as {
                    turn?: number; step?: number
                    message?: { source?: { callId?: string }; isError?: boolean }
                    error?: { name?: string; reason?: string }
                } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                const callId = b?.message?.source?.callId
                const tool = step?.tools.get(callId ?? '')
                if (tool) {
                    tool.isError = b?.message?.isError === true
                    tool.endedAt = rec.time
                    if (tool.isError) tool.error = b?.error?.reason ?? b?.error?.name ?? 'tool error'
                }
                break
            }
            case 'step/end': {
                const b = body as { turn?: number; step?: number } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                if (step) step.endedAt = rec.time
                break
            }
            case 'user/message': {
                // skill 注入来源（非直接用户提问）；skill 名精化见 README「已知边界」
                const src = String((body as { source?: unknown } | undefined)?.source ?? '')
                if (src && src !== 'prompt' && src !== 'goal') s.skills.add(src)
                break
            }
            default:
                break
        }
    }

    /** 会话结束：组装并返回 {@link ConversationTelemetryDto}，随后释放该会话状态。 */
    flushSession(sessionId: string, scope: { merchantId: string; departmentId: string; userId: string }, partial = false): ConversationTelemetryDto | undefined {
        const s = this.sessions.get(sessionId)
        if (!s) return undefined
        this.sessions.delete(sessionId)
        const costOf = (model: string, usage: TokenUsageTelemetryDto | undefined): number | undefined => {
            if (!this.pricing || !usage) return undefined
            const perMillion = this.pricing(model)
            if (typeof perMillion !== 'number' || perMillion <= 0) return undefined
            const tokens = (usage.input ?? 0) + (usage.output ?? 0)
            // costUSD = tokens/1e6 * perMillion；costCents = costUSD*100，保留两位小数
            return Math.round((tokens / 1_000_000) * perMillion * 100 * 100) / 100
        }
        const requests = s.stepOrder.map(key => finalizeStep(s, key, s.steps.get(key)!, costOf))
        const turns: TurnTelemetryDto[] = s.turnOrder.map((turn) => {
            const t = s.turns.get(turn)!
            // 汇总本 turn 各 step 的 usage
            let usage: TokenUsageTelemetryDto | undefined
            for (const step of s.steps.values()) {
                if (step.turn === turn) usage = sumUsage(usage, step.usage)
            }
            const costCents = turnsCost(t, s, costOf)
            return {
                turn,
                startedAt: t.startedAt,
                endedAt: t.endedAt,
                durationMs: Math.max(0, t.endedAt - t.startedAt),
                requests: t.requests,
                tools: t.tools,
                ...(t.reason === undefined ? {} : { reason: t.reason }),
                ...(t.interrupted ? { interrupted: true } : {}),
                ...(usage === undefined ? {} : { tokens: usage }),
                ...(costCents === undefined ? {} : { costCents }),
            }
        })
        const sessionCost = requests.reduce<number | undefined>((acc, r) => {
            if (r.costCents === undefined) return acc
            return (acc ?? 0) + r.costCents
        }, undefined)
        const startupMs = s.firstRequestAt !== undefined ? Math.max(0, s.firstRequestAt - s.startedAt) : undefined
        return {
            merchantId: scope.merchantId,
            departmentId: scope.departmentId,
            userId: scope.userId,
            sessionId: s.sessionId,
            startedAt: s.startedAt,
            endedAt: s.endedAt,
            basic: {
                ...(s.skills.size ? { skills: [...s.skills] } : {}),
                ...(s.connectors.size ? { connectors: [...s.connectors] } : {}),
            },
            requests,
            turns,
            ...(startupMs === undefined ? {} : { sessionStartupMs: startupMs }),
            ...(sessionCost === undefined ? {} : { costCents: sessionCost }),
            ...(partial ? { partial: true } : {}),
        }
    }

    /** 当前正在聚合的会话 Id 列表（卸载时全量 flush 用）。 */
    sessionIds(): string[] {
        return [...this.sessions.keys()]
    }

    /** 有多少会话正在聚合（调试 / 测试用）。 */
    get size(): number {
        return this.sessions.size
    }
}

/** 一个 turn 的成本 = 其 steps 成本之和（辅助：按 step 的 model 计价）。 */
function turnsCost(t: TurnEntry, s: SessionEntry, costOf: (model: string, usage: TokenUsageTelemetryDto | undefined) => number | undefined): number | undefined {
    let total: number | undefined
    for (const step of s.steps.values()) {
        if (step.turn === t.turn) {
            const c = costOf(s.header?.model ?? '', step.usage)
            if (c !== undefined) total = (total ?? 0) + c
        }
    }
    return total
}

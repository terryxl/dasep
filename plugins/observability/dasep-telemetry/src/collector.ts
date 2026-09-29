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
 *  - **tool call**：`tool/call` 记 `name` + 开始时间；`tool/result` 关联（`message.source.callId`）
 *    补 `isError` 与结束时间——**成功 `error` 为空，失败才记 `error.reason/name`**。
 *  - **provider / model**：缓存最近 `request/header` 的 `header.config`（LlmCallConfig）。
 *  - **会话级聚合 basic**：`skills`（`user/message` 非 prompt 注入来源，宽松提取，可再精化）、
 *    `connectors`（`tool/call.name` 去重）。
 *  - **无 traceId**（DSH 无原生 trace，不引入）。
 *
 * 事件字段命名对齐 vendored DSH `packages/core/session/src/types.ts` 的 `SessionEventMap`。
 */

import type { ConversationTelemetryDto, ModelRequestTelemetryDto, ToolCallTelemetryDto } from 'dasep-common'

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
    usage?: { input: number; output: number }
    interrupted?: boolean
    tools: Map<string, ToolEntry>
}

interface SessionEntry {
    sessionId: string
    startedAt: number
    endedAt: number
    header?: { provider: string; model: string }
    steps: Map<string, StepEntry>
    stepOrder: string[]
    skills: Set<string>
    connectors: Set<string>
}

function stepKey(turn: number, step: number): string {
    return `${turn}:${step}`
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
function finalizeStep(s: SessionEntry, key: string, step: StepEntry): ModelRequestTelemetryDto {
    const endedAt = step.endedAt ?? s.endedAt
    return {
        turn: step.turn,
        step: step.step,
        provider: s.header?.provider ?? '',
        model: s.header?.model ?? '',
        startedAt: step.startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - step.startedAt),
        tokens: step.usage,
        interrupted: step.interrupted,
        tools: finalizeTools(step, endedAt),
    }
}

/** 按会话聚合遥测的采集器。每会话一份 {@link SessionEntry}，`consume` 逐事件推进。 */
export class ConversationCollector {
    private readonly sessions = new Map<string, SessionEntry>()

    /** 消费一条 DSH 会话遥测记录（非阻塞；从 `session/event` 热路径同步调用）。 */
    consume(rec: SessionTelemetryRecord): void {
        if (rec.channel === 'ops') return
        const sessionId = String(rec.attributes['session.id'] ?? '')
        if (!sessionId) return
        const type = String(rec.attributes['event.type'] ?? '')
        let s = this.sessions.get(sessionId)
        if (!s) {
            s = { sessionId, startedAt: rec.time, endedAt: rec.time, steps: new Map(), stepOrder: [], skills: new Set(), connectors: new Set() }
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
                break
            }
            case 'step/start': {
                const b = body as { turn?: number; step?: number } | undefined
                const turn = Number(b?.turn), step = Number(b?.step)
                const key = stepKey(turn, step)
                if (!Number.isNaN(turn) && !Number.isNaN(step) && !s.steps.has(key)) {
                    s.steps.set(key, { turn, step, startedAt: rec.time, tools: new Map() })
                    s.stepOrder.push(key)
                }
                break
            }
            case 'assistant/message': {
                const b = body as { turn?: number; step?: number; usage?: { input?: number; output?: number }; interrupted?: true } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                if (step && b?.usage && typeof b.usage.input === 'number') {
                    step.usage = { input: b.usage.input, output: typeof b.usage.output === 'number' ? b.usage.output : 0 }
                }
                if (step && b?.interrupted) step.interrupted = true
                break
            }
            case 'tool/call': {
                const b = body as { turn?: number; step?: number; callId?: string; name?: string } | undefined
                const step = s.steps.get(stepKey(Number(b?.turn), Number(b?.step)))
                if (step && b?.callId) {
                    step.tools.set(b.callId, { name: b.name ?? '', startedAt: rec.time, isError: false })
                    if (b.name) s.connectors.add(b.name)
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
    flushSession(sessionId: string, scope: { merchantId: string; departmentId: string; userId: string }): ConversationTelemetryDto | undefined {
        const s = this.sessions.get(sessionId)
        if (!s) return undefined
        this.sessions.delete(sessionId)
        const requests = s.stepOrder.map(key => finalizeStep(s, key, s.steps.get(key)!))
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

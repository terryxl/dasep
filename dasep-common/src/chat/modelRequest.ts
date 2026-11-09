/**
 * 数字员工「复制元数据」里的**本次模型请求信息**（2026-11-08）。
 *
 * ## 真源
 * DSH 持久事件 `assistant/message` 的定稿帧（`session/event` / `follow` snapshot 里同一形状）：
 *
 *     { type:'assistant/message', seq, data:{
 *         turn, step,
 *         message: { source: { kind:'model', provider, model }, ... },
 *         usage: { inputTokens, outputTokens, totalTokens?, cacheReadTokens?,
 *                  cacheWriteTokens?, reasoningTokens? },
 *         stream: [ { type:'text-chunks', time0, dt:[...] }, { type:'chunk', time, chunk } ]
 *     } }
 *
 * - `provider` / `model` 来自 `data.message.source`（精确路由，不是全局默认模型）；
 * - `usage` 是供应商**精确上报**值，`inputTokens` 不含缓存命中（另列 cacheRead/cacheWrite）；
 * - `durationMs` 由 `data.stream` 的时间戳跨度推算（尽力而为，取不到给 null）；
 * - 一轮里带工具调用会有多个 step → 用 `mergeModelRequests` 把 usage 累加、requests 计数。
 *
 * ## 为什么放 common
 * 后端（群聊消息落 `dasep_chat_message.model_json`）和前端（单聊直接从 `chat.events`
 * 按 seq 索引）都要解析同一种 wire 帧；放在零运行时依赖的 common 可避免两边口径漂移。
 */

/** 一次模型请求的 token 用量（供应商上报值；可选字段 = 该供应商没给）。 */
export interface MessageModelUsage {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens?: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
    readonly reasoningTokens?: number
}

/** 一条员工回复背后的模型请求摘要（单聊 = 一次请求；群聊 = 整轮请求汇总）。 */
export interface MessageModelRequest {
    /** 供应商路由 id（如 `deepseek-official`）；取不到为 null。 */
    readonly provider: string | null
    /** 实际使用的模型 id（如 `deepseek-chat`）；取不到为 null。 */
    readonly model: string | null
    /** 本轮模型请求次数（中间输出带工具调用时 > 1）。 */
    readonly requests: number
    /** token 用量汇总；所有请求都没上报时为 null。 */
    readonly usage: MessageModelUsage | null
    /** 模型流式输出耗时（ms）；时间戳取不到为 null。 */
    readonly durationMs: number | null
    /** DSH turn / step（定位用；群聊整轮汇总时 step 取最后一次）。 */
    readonly turn: number | null
    readonly step: number | null
}

/** 解析出的定稿事件信息（seq 用于单聊按 `m:<seq>` 对上气泡）。 */
export interface AssistantMessageEventInfo {
    readonly seq: number | null
    readonly turn: number | null
    readonly request: MessageModelRequest
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const asStr = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

function usageOf(raw: unknown): MessageModelUsage | null {
    const u = asRecord(raw)
    if (u === null) return null
    const input = asNum(u.inputTokens)
    const output = asNum(u.outputTokens)
    // 两个必有字段缺一 = 不是一份完整上报，别造半截数字。
    if (input === null || output === null) return null
    const out: MessageModelUsage & {
        totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number
    } = { inputTokens: input, outputTokens: output }
    const total = asNum(u.totalTokens)
    const cacheRead = asNum(u.cacheReadTokens)
    const cacheWrite = asNum(u.cacheWriteTokens)
    const reasoning = asNum(u.reasoningTokens)
    if (total !== null) out.totalTokens = total
    if (cacheRead !== null) out.cacheReadTokens = cacheRead
    if (cacheWrite !== null) out.cacheWriteTokens = cacheWrite
    if (reasoning !== null) out.reasoningTokens = reasoning
    return out
}

/**
 * `assistant/message.data.stream` → 流式输出耗时（ms）。
 * 打包记录是 `{time0, dt:[...]}`（time0 为首帧时间戳，dt 为相邻帧间隔），
 * 未打包记录是 `{time, chunk}`。取全流 min(start) ~ max(end) 的跨度。
 */
function streamDurationMs(raw: unknown): number | null {
    if (!Array.isArray(raw) || raw.length === 0) return null
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const item of raw) {
        const r = asRecord(item)
        if (r === null) continue
        const t0 = asNum(r.time0)
        if (t0 !== null) {
            min = Math.min(min, t0)
            max = Math.max(max, t0)
            if (Array.isArray(r.dt)) {
                let acc = t0
                for (const d of r.dt) {
                    const dv = asNum(d)
                    if (dv !== null) acc += dv
                }
                max = Math.max(max, acc)
            }
            continue
        }
        const t = asNum(r.time)
        if (t !== null) {
            min = Math.min(min, t)
            max = Math.max(max, t)
        }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) return null
    const ms = max - min
    return Number.isFinite(ms) && ms >= 0 ? ms : null
}

/**
 * 解析一条 `assistant/message` 定稿事件。
 * 非该类型 / 既无 source 也无 usage / 事件体不是对象 → null（调用方跳过，不进元数据）。
 */
export function parseAssistantMessageEvent(event: unknown): AssistantMessageEventInfo | null {
    const ev = asRecord(event)
    if (ev === null || ev.type !== 'assistant/message') return null
    const data = asRecord(ev.data)
    if (data === null) return null
    const message = asRecord(data.message)
    const source = asRecord(message?.source)
    const provider = asStr(source?.provider)
    const model = asStr(source?.model)
    const usage = usageOf(data.usage)
    if (provider === null && model === null && usage === null) return null
    const durationMs = streamDurationMs(data.stream)
    return {
        seq: asNum(ev.seq),
        turn: asNum(data.turn),
        request: {
            provider,
            model,
            requests: 1,
            usage,
            durationMs,
            turn: asNum(data.turn),
            step: asNum(data.step),
        },
    }
}

/** 合并同轮多次模型请求：usage 累加、耗时累加、provider/model 取最后一次。 */
export function mergeModelRequests(
    a: MessageModelRequest,
    b: MessageModelRequest,
): MessageModelRequest {
    let usage: MessageModelUsage | null = null
    if (a.usage !== null || b.usage !== null) {
        const ua = a.usage
        const ub = b.usage
        const sum = (key: keyof MessageModelUsage): number => (ua?.[key] ?? 0) + (ub?.[key] ?? 0)
        const merged: {
            -readonly [K in keyof MessageModelUsage]: MessageModelUsage[K]
        } = {
            inputTokens: sum('inputTokens'),
            outputTokens: sum('outputTokens'),
        }
        for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
            if (ua?.[key] !== undefined || ub?.[key] !== undefined) merged[key] = sum(key)
        }
        usage = merged
    }
    const durationMs = a.durationMs === null && b.durationMs === null
        ? null
        : (a.durationMs ?? 0) + (b.durationMs ?? 0)
    return {
        provider: b.provider ?? a.provider,
        model: b.model ?? a.model,
        requests: a.requests + b.requests,
        usage,
        durationMs,
        turn: b.turn ?? a.turn,
        step: b.step ?? a.step,
    }
}

/**
 * 单聊用：把 `useChatSession.events` 里的定稿帧按 seq 索引，供气泡按 `m:<seq>` 查。
 * 同一 seq 只会出现一次；防御性起见若重复则合并（不应发生）。
 */
export function modelRequestIndexBySeq(
    events: readonly unknown[],
): ReadonlyMap<number, MessageModelRequest> {
    const index = new Map<number, MessageModelRequest>()
    for (const event of events) {
        const info = parseAssistantMessageEvent(event)
        if (info === null || info.seq === null) continue
        const prev = index.get(info.seq)
        index.set(info.seq, prev === undefined ? info.request : mergeModelRequests(prev, info.request))
    }
    return index
}

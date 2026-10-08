/**
 * 会话遥测 sink 装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 把 {@link SessionTelemetrySink} 挂成 DSH 的 `sessionTelemetry` 服务（经 `ctx.provide`，
 * cordis 同名覆盖语义），采集器消费 ledger 记录 → 会话结束时经 `ctx.dasepTelemetrySdk`
 * 上报云端 / 本地落盘。会话结束信号 = ops `shutdown` 标记 / 卸载时 flush。
 *
 * ## 五层优化（docs 讨论定稿）
 *  1. **turn 级聚合**：collector 消费 turn/start + turn/end（reason），DTO 带 turns；
 *  2. **会话头尾**：firstRequestAt → sessionStartupMs（壳层 create/selectModel 打点留后续）；
 *  3. **死配置生效**：allowed_fields（白名单过滤，仅显式配置启用）、aggregation_windows（窗口聚合）、
 *     export_targets（cloud / local）、local_retention_days（本地保留清理）、
 *     alert_error_rate_ratio（错误率告警）、price_table（成本估算）、snapshot_interval_seconds（快照节奏）；
 *  4. **上报时机**：定期 partial 快照（防崩溃丢数据），卸载/ops shutdown 全量最终包；
 *  5. **成本维度**：按 price_table（model → 每 1M token USD）估算 costCents；缺单价表不算。
 *
 * 上报身份（merchant/department/userId）从 `ctx.dasepHttp.identity()` 取；未登录或
 * 无云端 SDK 时跳过上报（不静默丢错，本地单机天然无上报）。
 */

import type { DasepContext } from 'dasep-common'
import { getLogRoot, getDefaultLogger } from 'dasep-common'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConversationCollector, type SessionTelemetryRecord, type SessionTelemetrySink } from '../service/collector.ts'
import type { TelemetryConfig } from './config.ts'
import type { ConversationTelemetryDto, TelemetryWindowAggregateDto } from 'dasep-common'

/** 卸载句柄：调用后 sink 进入终止态，后续重复调用幂等。 */
export interface TelemetrySinkHandle {
    dispose(): void
}

type Target = 'cloud' | 'local'

function normalizeTargets(raw: unknown): Set<Target> {
    const list = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : []
    if (list.length === 0) return new Set(['cloud'])
    const out = new Set<Target>()
    for (const t of list) if (t === 'cloud' || t === 'local') out.add(t)
    return out.size > 0 ? out : new Set(['cloud'])
}

/** 白名单过滤：仅当显式配置且非空时启用（旧默认值会把核心字段砍光，见 config.ts 注释）。 */
function normalizeAllowedFields(raw: unknown): Set<string> | null {
    if (!Array.isArray(raw) || raw.length === 0) return null
    const out = new Set<string>()
    for (const k of raw) if (typeof k === 'string' && k.length > 0) out.add(k)
    return out.size > 0 ? out : null
}

function pickAllowed(value: unknown, allowed: Set<string> | null): unknown {
    if (!allowed) return value
    if (Array.isArray(value)) return value.map((v) => pickAllowed(v, allowed))
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value)) {
            if (allowed.has(k)) out[k] = pickAllowed(v, allowed)
        }
        return out
    }
    return value
}

type WindowKind = 'minute' | 'hour' | 'day'

function shortestWindow(raw: unknown): WindowKind | null {
    const list = Array.isArray(raw) ? raw.filter((w): w is string => typeof w === 'string') : []
    if (list.includes('minute')) return 'minute'
    if (list.includes('hour')) return 'hour'
    if (list.includes('day')) return 'day'
    return null
}

function windowKey(kind: WindowKind, t: number): string {
    const d = new Date(t)
    const p = (n: number): string => String(n).padStart(2, '0')
    const ymd = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    if (kind === 'day') return ymd
    if (kind === 'hour') return `${ymd}T${p(d.getHours())}`
    return `${ymd}T${p(d.getHours())}:${p(d.getMinutes())}`
}

interface WindowAggState {
    kind: WindowKind
    key: string
    sessions: Set<string>
    requests: number
    errorCount: number
    tools: number
    sumDurationMs: number
    sumInput: number
    sumOutput: number
    sumCost?: number
}

function buildPricing(table: Record<string, unknown> | undefined): ((model: string) => number | undefined) | undefined {
    if (!table || Object.keys(table).length === 0) return undefined
    return (model: string) => {
        const v = table[model]
        return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
    }
}

/** 本地明细目录：~/.dasep/logs/telemetry/<dateKey>/ */
function telemetryDir(dateKey: string): string {
    return join(getLogRoot(), 'telemetry', dateKey)
}

/**
 * 构建会话遥测 sink 并挂到 `ctx.provide('sessionTelemetry')`。
 * 返回卸载句柄；`config.enabled === false` 或缺 provide 接缝（未挂 DSH）时告警并返回
 * undefined（静默跳过装配）。
 */
export function installTelemetrySink(
    ctx: DasepContext,
    config: TelemetryConfig,
): TelemetrySinkHandle | undefined {
    if (config.enabled === false) {
        ctx.dasepLogger?.warn('遥测总开关已关闭（config.enabled === false），跳过会话遥测装配')
        return undefined
    }
    if (!ctx.provide) {
        ctx.dasepLogger?.warn('无 provide 接缝（未挂 DSH），跳过会话遥测装配')
        return undefined
    }

    const pricing = buildPricing(config.price_table)
    const collector = new ConversationCollector(pricing)
    const targets = normalizeTargets(config.export_targets)
    const allowed = normalizeAllowedFields(config.allowed_fields)
    const retentionDays = config.local_retention_days ?? 7
    const alertRatio = config.alert_error_rate_ratio ?? 0.1
    const snapshotMs = Math.max(5_000, (config.snapshot_interval_seconds ?? 60) * 1_000)
    const windowKind = shortestWindow(config.aggregation_windows)
    const windows = new Map<string, WindowAggState>()

    const log = ctx.dasepLogger

    /** 落盘 local target（JSONL 追加：每会话一行 JSON）。 */
    const writeLocal = (dto: ConversationTelemetryDto): void => {
        try {
            const dateKey = String(dto.startedAt > 0 ? new Date(dto.startedAt).toISOString().slice(0, 10) : 'unknown')
            const dir = telemetryDir(dateKey)
            mkdirSync(dir, { recursive: true })
            const file = join(dir, `${dto.sessionId}-${dto.startedAt}.json`)
            writeFileSync(file, `${JSON.stringify(dto)}\n`, { encoding: 'utf8', flag: 'a' })
            log?.info(`[dasep-telemetry] 本地落盘：${file}`)
        } catch (err) {
            const msg = `[dasep-telemetry] 本地落盘失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
            const log2 = log ?? getDefaultLogger('dasep-telemetry')
            log2.error(msg)
        }
    }

    /** 清理超过保留天数的本地明细目录。 */
    const runRetention = (): void => {
        if (!targets.has('local')) return
        try {
            const base = join(getLogRoot(), 'telemetry')
            const cutoff = Date.now() - retentionDays * 86_400_000
            for (const name of readdirSync(base)) {
                const m = /^(\d{4}-\d{2}-\d{2})$/.exec(name)
                if (!m) continue
                if (new Date(`${m[1]}T00:00:00`).getTime() < cutoff) {
                    rmSync(join(base, name), { recursive: true, force: true })
                    log?.info(`[dasep-telemetry] 清理过期明细目录：${name}`)
                }
            }
        } catch (err) {
            const msg = `[dasep-telemetry] 本地保留清理失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
            const log2 = log ?? getDefaultLogger('dasep-telemetry')
            log2.error(msg)
        }
    }

    /** 窗口聚合（只计入最终包，partial 快照只用于防崩溃上传，不进统计）。 */
    const aggregate = (dto: ConversationTelemetryDto): TelemetryWindowAggregateDto | undefined => {
        if (!windowKind || dto.partial) return undefined
        const key = windowKey(windowKind, dto.endedAt)
        let w = windows.get(key)
        if (!w) {
            w = { kind: windowKind, key, sessions: new Set(), requests: 0, errorCount: 0, tools: 0, sumDurationMs: 0, sumInput: 0, sumOutput: 0 }
            windows.set(key, w)
        }
        if (w.sessions.has(dto.sessionId)) return undefined
        w.sessions.add(dto.sessionId)
        for (const r of dto.requests) {
            w.requests += 1
            w.sumDurationMs += r.durationMs
            w.tools += r.tools.length
            if (r.tokens) {
                w.sumInput += r.tokens.input
                w.sumOutput += r.tokens.output
            }
            for (const t of r.tools) if (t.isError) w.errorCount += 1
            if (r.costCents !== undefined) w.sumCost = (w.sumCost ?? 0) + r.costCents
        }
        return {
            merchantId: dto.merchantId,
            departmentId: dto.departmentId,
            userId: dto.userId,
            window: w.kind,
            windowKey: w.key,
            sessions: w.sessions.size,
            requests: w.requests,
            errorCount: w.errorCount,
            errorRate: w.requests > 0 ? w.errorCount / w.requests : 0,
            sumDurationMs: w.sumDurationMs,
            sumInputTokens: w.sumInput,
            sumOutputTokens: w.sumOutput,
            tools: w.tools,
            ...(w.sumCost === undefined ? {} : { sumCostCents: w.sumCost }),
        }
    }

    /** 告警：窗口错误率超阈值。 */
    const alertIfSpike = (agg: TelemetryWindowAggregateDto): void => {
        if (agg.errorRate > alertRatio) {
            log?.warn(`[dasep-telemetry] 错误率突增告警：${agg.window}/${agg.windowKey} errorRate=${(agg.errorRate * 100).toFixed(1)}% > 阈值 ${(alertRatio * 100).toFixed(1)}%`)
        }
    }

    /** 会话结束（或快照）→ 聚合 + 上报/落盘（幂等；缺身份/缺 SDK 时告警跳过）。 */
    const flushAndUpload = async (sessionId: string, partial: boolean): Promise<void> => {
        let scope: { merchantId: string; departmentId: string; userId: string }
        const scopeOf = (): { merchantId: string; departmentId: string; userId: string } => {
            if (!ctx.dasepHttp) return { merchantId: '', departmentId: '', userId: '' }
            const id = ctx.dasepHttp.identity()
            return { merchantId: id.merchantId, departmentId: id.departmentId, userId: id.userId }
        }
        try {
            scope = scopeOf()
        } catch (err) {
            log?.warn(`[dasep-telemetry] 会话 ${sessionId} 上报缺身份，跳过：${(err as Error)?.message ?? err}`)
            collector.flushSession(sessionId, { merchantId: '', departmentId: '', userId: '' })
            return
        }
        const dto = collector.flushSession(sessionId, scope, partial)
        if (!dto) return
        const filtered = pickAllowed(dto, allowed) as ConversationTelemetryDto
        const agg = aggregate(filtered)
        if (agg) alertIfSpike(agg)
        if (targets.has('local')) writeLocal(filtered)
        if (targets.has('cloud') && ctx.dasepTelemetrySdk) {
            try {
                await ctx.dasepTelemetrySdk.uploadConversation(filtered)
            } catch (err) {
                log?.error(`[dasep-telemetry] 会话 ${sessionId} 上报失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
            }
        }
        if (agg && targets.has('cloud') && ctx.dasepTelemetrySdk) {
            try {
                await ctx.dasepTelemetrySdk.uploadWindowAggregate?.(agg)
            } catch (err) {
                log?.error(`[dasep-telemetry] 窗口聚合 ${agg.window}/${agg.windowKey} 上报失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
            }
        }
    }

    const sink: SessionTelemetrySink = {
        emit: (rec: SessionTelemetryRecord) => {
            if (rec.channel === 'ops' && String(rec.attributes['telemetry.op'] ?? '') === 'shutdown') {
                const sid = String(rec.attributes['session.id'] ?? '')
                if (sid) void flushAndUpload(sid, false)
                return
            }
            collector.consume(rec)
        },
        shutdown: async () => {
            // 卸载：把仍驻留的会话逐一聚合上报（ops shutdown 已处理的不会重复）
            for (const sid of collector.sessionIds()) {
                await flushAndUpload(sid, false)
            }
        },
    }

    ctx.provide('sessionTelemetry', sink)

    // 定期 partial 快照（防崩溃丢数据）：有 ctx.dasepTimer 用 timer（context 销毁自动清理），
    // 否则 setInterval + 手动清理兜底。
    const disposers: Array<() => void> = []
    const snapshot = (): void => {
        for (const sid of collector.sessionIds()) {
            void flushAndUpload(sid, true)
        }
        runRetention()
    }
    const timer = ctx.dasepTimer as { interval?(fn: () => void, delay: number): () => void } | undefined
    if (typeof timer?.interval === 'function') {
        disposers.push(timer.interval(snapshot, snapshotMs))
    } else {
        const handle = setInterval(snapshot, snapshotMs)
        disposers.push(() => clearInterval(handle))
    }

    let disposed = false
    return {
        dispose: () => {
            if (disposed) return
            disposed = true
            for (const d of disposers) { try { d() } catch { /* 清理失败忽略 */ } }
            void sink.shutdown()
        },
    }
}

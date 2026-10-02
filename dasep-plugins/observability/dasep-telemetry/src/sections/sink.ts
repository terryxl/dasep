/**
 * 会话遥测 sink 装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 把 {@link SessionTelemetrySink} 挂成 DSH 的 `sessionTelemetry` 服务（经 `ctx.provide`，
 * cordis 同名覆盖语义），采集器消费 ledger 记录 → 会话结束时经 `ctx.dasepTelemetrySdk`
 * 上报云端。会话结束信号 = ops `shutdown` 标记 / 卸载时 flush。
 * 上报身份（merchant/department/userId）从 `ctx.dasepHttp.identity()` 取；未登录或
 * 无云端 SDK 时跳过上报（不静默丢错，本地单机天然无上报）。
 */

import type { DasepContext } from 'dasep-common'
import { ConversationCollector, type SessionTelemetryRecord, type SessionTelemetrySink } from '../service/collector.ts'
import type { TelemetryConfig } from './config.ts'

/** 卸载句柄：调用后 sink 进入终止态，后续重复调用幂等。 */
export interface TelemetrySinkHandle {
    dispose(): void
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

    const collector = new ConversationCollector()

    /** 会话结束 → 聚合 + 上报（幂等；缺身份/缺 SDK 时告警跳过）。 */
    const flushAndUpload = async (sessionId: string): Promise<void> => {
        if (!ctx.dasepTelemetrySdk || !ctx.dasepHttp) {
            // 本地单机 / 未连云端：无上报目标，释放状态即可
            collector.flushSession(sessionId, { merchantId: '', departmentId: '', userId: '' })
            return
        }
        let scope: { merchantId: string; departmentId: string; userId: string }
        try {
            const id = ctx.dasepHttp.identity()
            scope = { merchantId: id.merchantId, departmentId: id.departmentId, userId: id.userId }
        } catch (err) {
            ctx.dasepLogger?.warn(`[dasep-telemetry] 会话 ${sessionId} 上报缺身份，跳过：${(err as Error)?.message ?? err}`)
            collector.flushSession(sessionId, { merchantId: '', departmentId: '', userId: '' })
            return
        }
        const dto = collector.flushSession(sessionId, scope)
        if (dto && ctx.dasepTelemetrySdk) {
            try {
                await ctx.dasepTelemetrySdk.uploadConversation(dto)
            } catch (err) {
                ctx.dasepLogger?.error(`[dasep-telemetry] 会话 ${sessionId} 上报失败：${(err as Error)?.message ?? err}`)
            }
        }
    }

    const sink: SessionTelemetrySink = {
        emit: (rec: SessionTelemetryRecord) => {
            if (rec.channel === 'ops' && String(rec.attributes['telemetry.op'] ?? '') === 'shutdown') {
                const sid = String(rec.attributes['session.id'] ?? '')
                if (sid) void flushAndUpload(sid)
                return
            }
            collector.consume(rec)
        },
        shutdown: async () => {
            // 卸载：把仍驻留的会话逐一聚合上报（ops shutdown 已处理的不会重复）
            for (const sid of collector.sessionIds()) {
                await flushAndUpload(sid)
            }
        },
    }

    ctx.provide('sessionTelemetry', sink)

    let disposed = false
    return {
        dispose: () => {
            if (disposed) return
            disposed = true
            void sink.shutdown()
        },
    }
}

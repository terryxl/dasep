import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { ConversationCollector, type SessionTelemetryRecord, type SessionTelemetrySink } from './collector.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-telemetry'

/** cordis.yml 中声明的全部配置项 */
export interface TelemetryConfig {
  /** 遥测总开关（默认 true） */
  enabled?: boolean
  /** 内容零载荷硬约束，字段走白名单（A-7）（默认 true） */
  content_zero_payload?: boolean
  /** 遥测字段白名单，非白名单一律丢弃（默认 ["name","durationMs","size","status","errorCode","kind"]） */
  allowed_fields?: unknown[]
  /** 聚合时间窗口（默认 ["minute","hour","day"]） */
  aggregation_windows?: unknown[]
  /** Exporter 目标列表（默认 []） */
  export_targets?: unknown[]
  /** 本地明细保留天数（默认 7） */
  local_retention_days?: number
  /** 错误率突增告警阈值（默认 0.1） */
  alert_error_rate_ratio?: number
}

/**
 * 装配会话链路遥测采集：实现 `SessionTelemetrySink` 挂成 DSH 的 `sessionTelemetry` 服务
 * （经 `ctx.provide`，cordis 同名覆盖语义，需与 DSH 默认 backend 协调），
 * 采集器消费 ledger 记录 → 会话结束时经 `ctx.dasepTelemetrySdk` 上报云端。
 *
 * 会话结束信号 = ops `shutdown` 标记 / 插件卸载时 flush。上报身份（merchant/department/
 * userId）从 `ctx.dasepHttp.identity()` 取；未登录或无云端 SDK 时跳过上报（不静默丢错，
 * 本地单机天然无上报）。
 */
export function apply(ctx: DasepContext, config: TelemetryConfig = {}) {
  ctx.logger.info('[dasep-telemetry] 已加载')

  const collector = new ConversationCollector()
  let installed = false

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
      ctx.logger.warn(`[dasep-telemetry] 会话 ${sessionId} 上报缺身份，跳过：${(err as Error)?.message ?? err}`)
      collector.flushSession(sessionId, { merchantId: '', departmentId: '', userId: '' })
      return
    }
    const dto = collector.flushSession(sessionId, scope)
    if (dto && ctx.dasepTelemetrySdk) {
      try {
        await ctx.dasepTelemetrySdk.uploadConversation(dto)
      } catch (err) {
        ctx.logger.error(`[dasep-telemetry] 会话 ${sessionId} 上报失败：${(err as Error)?.message ?? err}`)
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

  onStart(ctx, () => {
    if (config.enabled === false) return
    if (!ctx.provide) {
      ctx.logger.warn('[dasep-telemetry] 无 provide 接缝（未挂 DSH），跳过会话遥测装配')
      return
    }
    ctx.provide('sessionTelemetry', sink)
    installed = true
  })

  onStop(ctx, () => {
    if (installed) void sink.shutdown()
  })
}

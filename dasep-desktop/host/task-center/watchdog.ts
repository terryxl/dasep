/**
 * task-center/watchdog —— T6「三段式 stall 看门狗」。
 *
 * 补的洞（docs/dasep/concurrency-and-tasks.zh.md §4.3）：DSH 的守卫是**纵向**的（一条流内部的
 * 空闲超时），缺的是**横向**的 —— 跨会话/跨 job 的全局停滞检测。前端只有一个 90s/15min 的
 * 单会话看门狗（dsh-chat-resilience.zh.md），跨会话长任务卡住无人知。
 *
 * ★ 三级信号，**判据必须组合**（§4.3(a)）：
 *   S1 存活 = 还在 `ctx.jobs.list()` 里且未结算（弱证据，只说明没死）；
 *   S2 进展 = job 自报的 `progress` / `detail` 变了（中证据，**优先信它**）；
 *   S3 产出 = 输出环 `output.total` 增长（强证据）。
 *   ⇒ S3 停但 S2 在动是**完全正常**的（"下载 500MB，进度条在动但不产生新行"），
 *     所以判据是 `S3 停 > T1 && S2 停 > T2 && S1 仍 running`，且 **T2 > T1**。
 *   ⚠️ job 从不报 progress/detail（`hasProgress=false`）时**只按 S3 判 ② 告警**，
 *     永不因此升级到 ③ —— 「没有推进语义」不等于「没在推进」（§4.3(d) 输出断流那行）。
 *
 * ★ 三段式（§4.3(c)）：① 容忍期（≤T2，无动作）→ ② 告警期（T2~3×T2，标 `stale`）
 *   → ③ 劝退期（>3×T2 或超 deadline，标 `overdue`，**建议**停止）。
 *   **只告警、不自动杀**：长任务合法静默（等外部 API / 等人工）与真卡死在外部不可区分，
 *   自动杀会误杀，而误杀的代价不可逆（进度没了、可能已产生副作用）。人必须在环路里 ——
 *   与 dsh-chat-resilience「不无差别静默强断」、business-approval「审批永远等人」同一哲学。
 *
 * 阈值来自 heartbeat.ts（T14 声明覆盖全局默认）。
 *
 * 采样时机：① 桥内 ticker 每秒… 不，**每分钟**一拍（§4.3(d) 的节奏）；② 每次 `list` 请求顺手
 * 采一拍（前端 3s 一轮，等于把"进展/产出"的观测精度提到 3s，判定更准）。
 * 采样是**纯内存比对**，开销可忽略。终态 / 消失的 job 立即丢轨道（不会泄漏）。
 */

import { getDefaultLogger } from '../../../dasep-common/dist/index.js'
import { declarationFor, resolveThresholds } from './heartbeat.ts'
import { isTerminal, type JobViewLike } from './job-source.ts'

/** 看门狗 ticker 间隔（§4.3(d)：每分钟一拍）。 */
export const WATCHDOG_INTERVAL_MS = 60_000

const log = () => getDefaultLogger('dasep-task-watchdog')

/** 三段式的段位。 */
export type WatchLevel = 'ok' | 'stale' | 'overdue'

/** 单个 job 的看门狗视图（挂在 list 的每个 job 上，前端据此显示黄点/红点）。 */
export interface JobWatchView {
  level: WatchLevel
  /** 人话原因（前端直接显示）。 */
  reason: string
  /** 距上次 S3（产出）的毫秒数。 */
  outputIdleMs: number
  /** 距上次 S2（进展）的毫秒数。 */
  progressIdleMs: number
  /** 已运行毫秒数。 */
  elapsedMs: number
  /** 本 job 实际生效的阈值（声明覆盖后）—— 前端展示「容忍 X 分钟」用。 */
  outputStallMs: number
  progressStallMs: number
  deadlineMs: number
  /** true = 至少一项阈值来自心跳声明。 */
  declared: boolean
  /** true = 建议停止（③ 段位）。**仅仅是建议** —— 看门狗不替用户做决定。 */
  suggestKill: boolean
}

/** 看门狗总体摘要（list 响应里给前端做角标/配色）。 */
export interface WatchdogSummaryView {
  checkedAt: number
  intervalMs: number
  staleCount: number
  overdueCount: number
  /** jobId → 视图（只含在飞 job；终态/消失的不在内）。 */
  byJob: Record<string, JobWatchView>
}

/** 单 job 的观测轨道（纯内存，进程重启即重建）。 */
interface Track {
  /** 首次被本看门狗观测到的时间（S2 无信号时的静默起点）。 */
  firstSeenAt: number
  /** progress/detail 的合成签名（变化 = 有 S2 进展）。 */
  signature: string
  /** 上次见到的输出总字节（变化 = 有 S3 产出）。 */
  outputTotal: number
  lastProgressAt: number
  lastOutputAt: number
  /** 是否**曾经**见过 progress/detail（决定能否用 S2 判据）。 */
  hasProgress: boolean
}

function formatMs(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} 秒`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} 分钟`
  return `${(m / 60).toFixed(1)} 小时`
}

/** 看门狗实例（桥持有一个；不放在模块级单例，便于将来测试多实例）。 */
export class Watchdog {
  private tracks = new Map<string, Track>()
  private views = new Map<string, JobWatchView>()
  private checkedAt = 0

  /**
   * 采一拍：更新观测轨道并重算段位。
   *
   * @param jobs - 当前全量 job（live 视图）。
   * @param now - 采样时刻（默认 Date.now；测试可注入）。
   * @returns 本拍摘要。
   */
  sample(jobs: readonly JobViewLike[], now: number = Date.now()): WatchdogSummaryView {
    const nextTracks = new Map<string, Track>()
    const nextViews = new Map<string, JobWatchView>()

    for (const job of jobs) {
      // S1 存活：已结算的 job 不再监控（它的"停滞"是终态，不是问题）。
      if (isTerminal(job.status)) continue
      const signature = `${job.progress ?? ''}\u0000${job.detail ?? ''}`
      const outputTotal = job.output?.total ?? 0
      const hasProgressNow = job.progress !== undefined || job.detail !== undefined
      const prev = this.tracks.get(job.id)

      let track: Track
      if (prev === undefined) {
        // 首次观测：静默起点取**当前时刻**（不是 startedAt）——否则重启后 / 面板首次打开时
        // 会把一批本已安静很久的 job 一次性打成告警（狼来了）。
        track = {
          firstSeenAt: now,
          signature,
          outputTotal,
          lastProgressAt: now,
          lastOutputAt: now,
          hasProgress: hasProgressNow,
        }
      } else {
        track = {
          firstSeenAt: prev.firstSeenAt,
          signature,
          outputTotal,
          lastProgressAt: prev.lastProgressAt,
          lastOutputAt: prev.lastOutputAt,
          hasProgress: prev.hasProgress || hasProgressNow,
        }
        if (signature !== prev.signature) track.lastProgressAt = now
        if (outputTotal !== prev.outputTotal) track.lastOutputAt = now
      }

      const view = this.judge(job, track, now)
      nextTracks.set(job.id, track)
      nextViews.set(job.id, view)
    }

    const replaced = this.tracks.size > 0 && nextTracks.size !== this.tracks.size
    this.tracks = nextTracks
    this.views = nextViews
    this.checkedAt = now
    if (replaced) {
      log().info('在飞任务集合变化', {
        where: 'watchdog.ts#sample',
        fields: { tracked: nextTracks.size, stale: this.count('stale', nextViews), overdue: this.count('overdue', nextViews) },
      })
    }
    return this.summary()
  }

  /** 单 job 判定（三段式的核心，§4.3(a) 的组合判据）。 */
  private judge(job: JobViewLike, track: Track, now: number): JobWatchView {
    const decl = declarationFor(job.kind, job.id)
    const th = resolveThresholds(decl)
    const outputIdleMs = Math.max(0, now - track.lastOutputAt)
    const progressIdleMs = Math.max(0, now - track.lastProgressAt)
    const elapsedMs = Math.max(0, now - job.startedAt)

    let level: WatchLevel = 'ok'
    let reason = ''

    if (elapsedMs > th.deadlineMs) {
      // ③ 超期（§4.3(d) 检测项「job 超期」）—— 与"停没停"无关，跑太久本身就是信号。
      level = 'overdue'
      reason = `已运行 ${formatMs(elapsedMs)}，超过期限 ${formatMs(th.deadlineMs)}${th.declared ? '（声明值）' : ''}`
    } else if (track.hasProgress && progressIdleMs > th.escalateMs) {
      // ③ 劝退：S2 停了 3×T2 以上（有推进语义却推进不动）。
      level = 'overdue'
      reason = `进展停滞 ${formatMs(progressIdleMs)}（容忍上限 ${formatMs(th.progressStallMs)}）`
    } else if (outputIdleMs > th.outputStallMs && (!track.hasProgress || progressIdleMs > th.progressStallMs)) {
      // ② 告警：S3 停 > T1，且（无 S2 语义）或（S2 也停 > T2）。
      level = 'stale'
      reason = track.hasProgress
        ? `无输出 ${formatMs(outputIdleMs)}、进展停 ${formatMs(progressIdleMs)}，可能卡住`
        : `无输出 ${formatMs(outputIdleMs)}，可能卡住`
    }

    if (level !== 'ok') {
      log().info('看门狗告警（只提示，不自动停止）', {
        where: 'watchdog.ts#judge',
        fields: { jobId: job.id, kind: job.kind, level, outputIdleMs, progressIdleMs, elapsedMs },
      })
    }

    return {
      level,
      reason,
      outputIdleMs,
      progressIdleMs,
      elapsedMs,
      outputStallMs: th.outputStallMs,
      progressStallMs: th.progressStallMs,
      deadlineMs: th.deadlineMs,
      declared: th.declared,
      suggestKill: level === 'overdue',
    }
  }

  private count(level: WatchLevel, views: Map<string, JobWatchView>): number {
    let n = 0
    for (const v of views.values()) if (v.level === level) n += 1
    return n
  }

  /** 当前摘要（不采样，直接读上次结果）。 */
  summary(): WatchdogSummaryView {
    const byJob: Record<string, JobWatchView> = {}
    for (const [id, view] of this.views) byJob[id] = view
    return {
      checkedAt: this.checkedAt,
      intervalMs: WATCHDOG_INTERVAL_MS,
      staleCount: this.count('stale', this.views),
      overdueCount: this.count('overdue', this.views),
      byJob,
    }
  }
}

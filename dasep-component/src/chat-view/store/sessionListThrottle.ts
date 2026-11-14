/**
 * 会话列表「重复搬运」抑制策略 —— 纯函数、零运行时依赖，便于单测。
 *
 * 背景（docs/dasep/task-chat-request-audit.zh.md §4.1）：一次「点开任务对话」到停留 122 秒，
 * `session/list` 被拉 9 次、每次 198 KB，9 次响应除 rpcId 外字节级相同。数据没变却全量重传。
 *
 * 为什么用「内容感知的递增复用窗口」而不是固定节流：
 *  - 窗口 focus 的原始设计意图是「回到窗口时同步别处新建的会话」，固定节流会让同步变迟钝；
 *  - 但只要「连续几次拉回来的内容都没变」，就说明这段时间是静止的，可以逐步拉长刷新间隔；
 *  - 一旦内容发生变化立即归零，下一次刷新不设任何门槛，活跃期保持最高灵敏度；
 *  - 封顶 20s：长期静止时仍保证最多 20 秒真拉一次，不会无限期看不到别处的新会话。
 *
 * 真正彻底的解法是服务端条件请求（304 / delta，见文档 §5 P2），但 `session/list` 属 DSH
 * 供应商侧，本项目铁律不允许改 vendor；这里是自有侧能做到的等价近似。
 */
import type { SessionListItem } from "../services/types.ts"

/** 复用窗口阶梯（按「连续未变次数」取，下标 0 留给「刚变化」）。单位 ms。 */
const REUSE_WINDOW_STEPS_MS: readonly number[] = [0, 1_500, 4_000, 10_000, 20_000]

/** 连续未变次数 → 本次刷新至少应间隔多久；0 = 不抑制。 */
export function reuseWindowMs(unchangedStreak: number): number {
  if (unchangedStreak <= 0) return 0
  return REUSE_WINDOW_STEPS_MS[Math.min(unchangedStreak, REUSE_WINDOW_STEPS_MS.length - 1)]
}

/**
 * 会话列表指纹：只取前端真正消费的字段（`SessionListItem` 声明面）。
 *
 * DSH 的 `session/list` 还附带 `projections`（占响应体 60%+，见文档 §4.3 R8），侧栏完全不用；
 * 把它算进指纹会把「投影抖动」误判成数据变化、白拉一轮 198 KB。
 */
export function sessionListFingerprint(items: readonly SessionListItem[]): string {
  let out = String(items.length)
  for (const s of items) {
    out += `|${s.sessionId}:${s.updatedAt}:${s.running ? 1 : 0}:${s.blank ? 1 : 0}:${s.cwd ?? ""}`
  }
  return out
}

/** 拿到新结果后更新「连续未变」计数。首次成功只建立基线（记 1），之后相同才累加。 */
export function nextUnchangedStreak(
  streak: number,
  previousFingerprint: string,
  fingerprint: string,
): number {
  if (previousFingerprint === "") return 1
  if (previousFingerprint !== fingerprint) return 0
  return Math.min(streak + 1, REUSE_WINDOW_STEPS_MS.length)
}

export interface RefreshDecision {
  /** 写操作后的刷新：必须立即真拉，不受任何抑制。 */
  force: boolean
  /** `aux:false` 的高频轮询（3s running 状态 / 回合结束补刷）：自有节流语义，不受本窗口约束。 */
  highFrequency: boolean
  unchangedStreak: number
  /** 距上次成功拉取的毫秒数；首次（无基线）传 Infinity。 */
  elapsedMs: number
}

/** 是否复用现有 state、跳过本次网络请求。 */
export function shouldSkipRefresh(d: RefreshDecision): boolean {
  if (d.force || d.highFrequency) return false
  const window = reuseWindowMs(d.unchangedStreak)
  return window > 0 && d.elapsedMs < window
}

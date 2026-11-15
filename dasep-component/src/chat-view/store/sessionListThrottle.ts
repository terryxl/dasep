/**
 * `session/list` 重复搬运抑制 —— **只服务「推送通道不可用」的降级路径**。
 *
 * ## 现在的定位（2026-11-14 起）
 *
 * 正常路径已改为 `$events` 推送（`api-session/added|status|activity|removed`），
 * `session/list` 只在 `ready`（首连/重连）与写操作后拉一次 —— 那时**没有**反复全量，
 * 也不允许抑制：事件不回放，`ready` 后那次基线是断线期间变化的唯一补齐机会。
 *
 * 但 `$events` 可能拿不到（profile 没装 `@deepseek-ai/dsh-api-remotes`，或该连接未声明
 * `interactions=answer`，见 `browser-auth.ts:321-325`）。此时 `sessionListStore` 会退化为
 * 「窗口 focus / 页面可见时补拉一次」，那就回到了抓包里的高频形态（122s 内 9 次、198KB/次）。
 * 本文件就是那条降级路径的闸门：内容没变 → 按 0/1.5/4/10/20s 递增窗口直接复用，
 * 内容一变立即归零。
 *
 * ⚠️ 禁止把本文件接回正常路径：它会把 `ready` 后必须发的那次基线合并掉。
 */
import type { SessionListItem } from '../services/types.ts'

/** 连续「拉回来和上次一样」时的复用窗口阶梯（ms）。封顶 20s 保证别处新建会话可见。 */
export function reuseWindowMs(unchangedStreak: number): number {
  if (unchangedStreak <= 0) return 0
  if (unchangedStreak === 1) return 1_500
  if (unchangedStreak === 2) return 4_000
  if (unchangedStreak === 3) return 10_000
  return 20_000
}

/**
 * 会话列表内容指纹 —— 只取**前端消费面**（与 `SessionListItem` 声明一致）。
 *
 * 不消费 `projections`：DSH 每次都会带 16 个投影键（占 60.8% 体积），但侧栏的行
 * （id / 标题 / 时间 / 状态）与它无关；把它算进指纹会让「投影抖动」白白触发重拉。
 */
export function sessionListFingerprint(items: readonly SessionListItem[]): string {
  return items
    .map((s) => `${s.sessionId}|${s.updatedAt}|${s.cwd ?? ''}|${s.blank ? 1 : 0}|${s.running ? 1 : 0}`)
    .join('\n')
}

/** 连续未变次数：与上次相同则 +1，否则归零。 */
export function nextUnchangedStreak(streak: number, previousFingerprint: string, fingerprint: string): number {
  if (previousFingerprint === '') return 0
  return previousFingerprint === fingerprint ? streak + 1 : 0
}

/**
 * 是否跳过本次拉取。
 *
 * @param opts.force - 写操作后的真值校正，永不跳过。
 * @param opts.highFrequency - 旧 `aux:false` 的高频路径；那类调用本来就是为刷新 running 状态，
 *   合并掉会让转圈不更新，所以也不跳过（正常路径已删除这些调用点）。
 * @param opts.unchangedStreak - 连续未变次数（决定复用窗口）。
 * @param opts.elapsedMs - 距上次成功拉取的毫秒数（Infinity = 尚无基线）。
 */
export function shouldSkipRefresh(opts: {
  force: boolean
  highFrequency: boolean
  unchangedStreak: number
  elapsedMs: number
}): boolean {
  if (opts.force || opts.highFrequency) return false
  if (!Number.isFinite(opts.elapsedMs)) return false
  return opts.elapsedMs < reuseWindowMs(opts.unchangedStreak)
}

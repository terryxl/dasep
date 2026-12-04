/**
 * 任务故障归因（S35 容错闭环纯函数）。
 *
 * 员工执行任务时通过 `taskProgress({ failed })` 回写 `last_error` + `retry_count`（S16）。
 * S35 的 supervisorTimer 读这些字段做闭环决策：
 *   - transient（瞬态，可重试）：网络/超时/限流等 → 退回待认领自动重试（不超上限）；
 *   - blocked（被前置依赖卡住）：上游产物/前置任务未交付 → 挂起等待，不转死信、不烧重试次数；
 *   - business（业务失败，不可重试）：参数/权限/逻辑错误 → 直接转死信上报；
 *   - unknown（无错误信息）：按业务失败处理（宁可上报也不无限重试）。
 *
 * 纯函数、无 IO、无运行时依赖 —— 便于单测，且不放进 common（§17：员工专属逻辑留模块内）。
 */

/** 故障类别。 */
export type TaskFaultKind = 'transient' | 'blocked' | 'business' | 'unknown'

/** 自动重试上限：瞬态失败重试到此次数仍不成 → 转死信。 */
export const MAX_TASK_RETRY = 3

/** 瞬态故障特征（大小写不敏感匹配 last_error 文本）。 */
const TRANSIENT_PATTERNS: ReadonlyArray<RegExp> = [
  /timeout/i,
  /timed out/i,
  /econnreset/i,
  /econnrefused/i,
  /etimedout/i,
  /enotfound/i,
  /eai_/i,
  /\b503\b/,
  /\b502\b/,
  /\b504\b/,
  /network/i,
  /temporarily/i,
  /rate limit/i,
  /\b429\b/,
  /\bbusy\b/i,
  /try again/i,
  /临时/,
  /超时/,
  /网络/,
  /限流/,
  /稍后/,
  /稍候/,
  /重试/,
]

/**
 * 被前置依赖卡住的特征：上游产物 / 前置任务还没交付，当前任务无法继续。
 * 这类不是员工做错，也不是瞬态抖动 —— 应挂起等前置完成，不能判业务失败转死信。
 */
const BLOCKED_PATTERNS: ReadonlyArray<RegExp> = [
  /前置依赖/,
  /依赖未闭环/,
  /前置任务未完成/,
  /前置未完成/,
  /上游未完成/,
  /上游未交付/,
  /产物未交付/,
  /产物缺失/,
  /尚未交付/,
  /未交付/,
]

/**
 * 把任务失败原因归类为 transient / blocked / business / unknown。
 * 入参为空 → unknown（没有错误信息时按业务失败处理，避免无限重试瞬态误判）。
 */
export function classifyTaskFault(lastError: string | null | undefined): TaskFaultKind {
  if (!lastError || lastError.trim() === '') return 'unknown'
  for (const re of BLOCKED_PATTERNS) {
    if (re.test(lastError)) return 'blocked'
  }
  for (const re of TRANSIENT_PATTERNS) {
    if (re.test(lastError)) return 'transient'
  }
  return 'business'
}

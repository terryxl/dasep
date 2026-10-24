/**
 * 时间展示工具（dasep-common，浏览器安全，零依赖）。
 */

/** 相对时间展示基准精度（毫秒）。 */
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

/**
 * epoch 毫秒 → 相对时间文案（列表行摘要用）。
 *
 * 阶梯：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 周前 / N 个月前 / 具体日期(YYYY-MM-DD)。
 * @param ts - epoch 毫秒。
 * @param now - 当前时间（默认 Date.now()，便于测试注入）。
 */
export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  const diff = now - ts
  if (!Number.isFinite(ts) || diff < 0) return ''
  if (diff < MINUTE) return '刚刚'
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天前`
  if (diff < 30 * DAY) return `${Math.floor(diff / (7 * DAY))} 周前`
  if (diff < 365 * DAY) return `${Math.floor(diff / (30 * DAY))} 个月前`
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

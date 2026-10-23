/**
 * 文件指纹与增量判定（mtime + size 首判，变化才重解析）。
 *
 * 策略：mtime 与 size 都相同 → 视为未变，跳过（不必读文件算 hash，开销小）；
 * 任一变化 → 重解析。指纹随摄取状态落盘（`~/.dasep`），防重启全量重扫。
 */

import type { DocIngestFingerprint } from '@dasep-ai/common'

/** 从 stat 结果计算指纹。 */
export function computeFingerprint(stats: { mtimeMs: number; size: number }): DocIngestFingerprint {
    return { mtime: stats.mtimeMs, size: stats.size }
}

/** 指纹是否变化（prev 不存在 = 新增，视为变化）。 */
export function hasChanged(cur: DocIngestFingerprint, prev?: DocIngestFingerprint): boolean {
    return prev === undefined || prev.mtime !== cur.mtime || prev.size !== cur.size
}

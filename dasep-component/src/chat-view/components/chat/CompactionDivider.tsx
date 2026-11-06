import styles from '../../styles/chat.module.scss'

export type CompactionStatus = 'compacting' | 'done' | 'failed'

/**
 * 压缩分隔线（2026-11-06）：居中「—— ✓ 上下文已压缩 ——」。
 *
 * 主聊天与数字员工群聊/单聊共用同一视觉（chat.module.scss 的 .compactionDivider 一族）。
 * **不显示释放 token 数**：数字员工口径明确「不显示上下文用量」，只给最小标识。
 */
export function CompactionDivider({ status = 'done' }: { status?: CompactionStatus }) {
  const icon = status === 'compacting' ? '…' : status === 'done' ? '✓' : '✕'
  const text =
    status === 'compacting' ? '正在压缩上下文…' : status === 'done' ? '上下文已压缩' : '压缩失败'
  return (
    <div className={styles.compactionDivider}>
      <span className={styles.compactionLine} />
      <span className={styles.compactionIcon}>{icon}</span>
      <span className={styles.compactionText}>{text}</span>
      <span className={styles.compactionLine} />
    </div>
  )
}

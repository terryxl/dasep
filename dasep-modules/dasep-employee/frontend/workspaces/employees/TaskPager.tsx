/**
 * 任务板分页器（2026-10-30）—— **模块内自研**，不再引 @dasep-ai/component 的 ViewPager
 * （可选模块自包含铁律：数字员工的 UI 代码一律落在本模块前端，不往通用组件包加东西）。
 *
 * 视觉与交互对齐全域数映列表的翻页：条数切换 + 上一页 / 页码 / 下一页。
 */
import styles from './employees.module.scss'

export default function TaskPager({ page, pageCount, size, sizeOptions, disabled, onPageChange, onSizeChange }: {
  /** 当前页（1 起）。 */
  page: number
  pageCount: number
  /** 每页条数。 */
  size: number
  sizeOptions: number[]
  disabled?: boolean
  onPageChange: (page: number) => void
  onSizeChange: (size: number) => void
}) {
  const btn = (label: string, title: string, enabled: boolean, onClick: () => void, active = false) => (
    <button
      type="button"
      className={active ? `${styles.pagerBtn} ${styles.pagerBtnActive}` : styles.pagerBtn}
      title={title}
      disabled={disabled || !enabled}
      onClick={onClick}
    >
      {label}
    </button>
  )

  return (
    <div className={styles.pager}>
      <span className={styles.pagerInfo}>每页</span>
      <select
        className={styles.pagerSize}
        value={size}
        disabled={disabled}
        onChange={(e) => onSizeChange(Number(e.target.value))}
        aria-label="每页条数"
      >
        {sizeOptions.map((n) => (
          <option key={n} value={n}>{n}</option>
        ))}
      </select>
      <span className={styles.pagerInfo}>条</span>
      <span className={styles.pagerSpacer} />
      {btn('‹ 上一页', '上一页', page > 1, () => onPageChange(page - 1))}
      <span className={styles.pagerInfo}>第 {page} / {pageCount} 页</span>
      {btn('下一页 ›', '下一页', page < pageCount, () => onPageChange(page + 1))}
    </div>
  )
}

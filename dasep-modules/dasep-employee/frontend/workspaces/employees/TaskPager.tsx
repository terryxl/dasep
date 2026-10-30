/**
 * 任务板分页器（2026-10-30）—— **模块内自研**，不再引 @dasep-ai/component 的 ViewPager
 * （可选模块自包含铁律：数字员工的 UI 代码一律落在本模块前端，不往通用组件包加东西）。
 *
 * 视觉与交互对齐全域数映列表的翻页：条数切换 + 总数 + 上一页 / 页码 / 下一页。
 */
import styles from './employees.module.scss'

export default function TaskPager({ page, pageCount, size, sizeOptions, total, disabled, onPageChange, onSizeChange }: {
  /** 当前页（1 起）。 */
  page: number
  pageCount: number
  /** 每页条数。 */
  size: number
  sizeOptions: number[]
  /** 总条数（仅用于展示）。 */
  total: number
  disabled?: boolean
  onPageChange: (page: number) => void
  onSizeChange: (size: number) => void
}) {
  /** 页码窗口：页数少时全展示，多时只留首尾与当前页附近，中间用省略号。 */
  const pageItems: (number | 'gap-l' | 'gap-r')[] = []
  if (pageCount <= 7) {
    for (let p = 1; p <= pageCount; p += 1) pageItems.push(p)
  } else {
    pageItems.push(1)
    if (page > 3) pageItems.push('gap-l')
    const start = Math.max(2, page - 1)
    const end = Math.min(pageCount - 1, page + 1)
    for (let p = start; p <= end; p += 1) pageItems.push(p)
    if (page < pageCount - 2) pageItems.push('gap-r')
    pageItems.push(pageCount)
  }

  const navBtn = (label: string, title: string, enabled: boolean, onClick: () => void) => (
    <button
      type="button"
      className={styles.pagerBtn}
      title={title}
      disabled={disabled || !enabled}
      onClick={onClick}
    >
      {label}
    </button>
  )

  return (
    <div className={styles.pager}>
      <div className={styles.pagerMeta}>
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
        <span className={styles.pagerTotal}>共 {total} 条</span>
      </div>
      <span className={styles.pagerSpacer} />
      <div className={styles.pagerPages}>
        {navBtn('‹', '上一页', page > 1, () => onPageChange(page - 1))}
        {pageItems.map((item) =>
          typeof item === 'number' ? (
            <button
              key={item}
              type="button"
              className={item === page ? `${styles.pagerNum} ${styles.pagerNumActive}` : styles.pagerNum}
              title={`第 ${item} 页`}
              disabled={disabled}
              onClick={() => onPageChange(item)}
            >
              {item}
            </button>
          ) : (
            <span key={item} className={styles.pagerGap}>…</span>
          ),
        )}
        {navBtn('›', '下一页', page < pageCount, () => onPageChange(page + 1))}
      </div>
    </div>
  )
}

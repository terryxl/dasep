/**
 * 数据视图 · 翻页区 —— 每页条数 + 上/下页。
 *
 * 完全受控、纯展示：只上报「要第几页 / 每页几条」，不自己算也不自己发意图。
 * 不带「共 N 条」（产品口径已去掉）。
 */

import type { ViewPagerProps } from './types.ts'
import styles from '../../styles/schema-view.module.scss'

export default function ViewPager({
    page,
    pageCount,
    size,
    sizeOptions,
    disabled = false,
    onPageChange,
    onSizeChange,
}: ViewPagerProps) {
    return (
        <footer className={styles.pagination}>
            <select
                className={styles.pageSize}
                value={size}
                disabled={disabled}
                aria-label="每页条数"
                onChange={(event) => onSizeChange(Number(event.target.value))}
            >
                {sizeOptions.map((option) => (
                    <option key={option} value={option}>
                        {option} 条/页
                    </option>
                ))}
            </select>
            <span className={styles.pageNav}>
                <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={disabled || page <= 1}
                    onClick={() => onPageChange(page - 1)}
                >
                    上一页
                </button>
                <span className={styles.pageInfo}>
                    {page} / {pageCount}
                </span>
                <button
                    type="button"
                    className={styles.pageBtn}
                    disabled={disabled || page >= pageCount}
                    onClick={() => onPageChange(page + 1)}
                >
                    下一页
                </button>
            </span>
        </footer>
    )
}

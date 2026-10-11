/**
 * 数据视图 · 批量动作条（列表下方）。
 *
 * 只画动作按钮（图标按钮，提示走 `title`），不再有横条与「已选 N 项」计数。
 * 非空时由 `DataListView` 渲染在列表下方。
 */

import type { ViewBatchBarProps } from './types.ts'
import ViewActions from './ViewActions.tsx'
import styles from '../../styles/schema-view.module.scss'

export default function ViewBatchBar({ actions, disabled = false, onAction }: ViewBatchBarProps) {
    return (
        <div className={styles.batchBar}>
            <ViewActions actions={actions} disabled={disabled} onAction={onAction} />
        </div>
    )
}

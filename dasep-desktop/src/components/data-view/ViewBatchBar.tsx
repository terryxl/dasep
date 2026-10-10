/**
 * 数据视图 · 批量操作条 —— 已选计数 + 批量按钮。
 *
 * 只在有批量动作时由组合器渲染。
 */

import type { ViewBatchBarProps } from './types.ts'
import ViewActions from './ViewActions.tsx'
import styles from '../../styles/schema-view.module.scss'

export default function ViewBatchBar({ count, actions, disabled = false, onAction }: ViewBatchBarProps) {
    return (
        <div className={styles.batchBar}>
            <span className={styles.batchText}>已选 {count} 项</span>
            <ViewActions actions={actions} disabled={disabled} onAction={onAction} />
        </div>
    )
}

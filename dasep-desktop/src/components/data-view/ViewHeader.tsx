/**
 * 数据视图 · 头部 —— 标题 + 工具栏按钮（+ 右侧附加内容）。
 *
 * 不带计数（「共 N 条」已按产品口径去掉）。
 */

import type { ViewHeaderProps } from './types.ts'
import ViewActions from './ViewActions.tsx'
import styles from '../../styles/schema-view.module.scss'

export default function ViewHeader({ title, toolbar, extra, disabled = false, onAction }: ViewHeaderProps) {
    return (
        <header className={styles.head}>
            <div className={styles.headMain}>
                <h2 className={styles.title}>{title}</h2>
            </div>
            <div className={styles.toolbar}>
                <ViewActions actions={toolbar} disabled={disabled} onAction={onAction} />
                {extra}
            </div>
        </header>
    )
}

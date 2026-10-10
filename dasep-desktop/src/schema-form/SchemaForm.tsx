/**
 * 表单视图 —— 分组字段 + 提交 / 取消。
 *
 * **完全受控**：值来自 `field.value`，改动经 `onFieldChange(name, value)` 交回宿主，
 * 宿主回写状态并重建 `PageModel`。所以本组件没有「值」这份状态 —— 只有控件内部
 * 为了输入体验而存在的缓冲（tags 草稿、JSON 原始文本）。
 *
 * 栅格列数用 `model.columns`（`data-columns` 驱动 CSS），每格跨列数用 `field.span`。
 */

import type { SchemaFormProps } from './types.ts'
import { resolveActionIntent } from './intent.ts'
import { resolveWidgetComponent } from './widgets/index.tsx'
import { mergeTexts } from './texts.ts'
import FieldShell from './FieldShell.tsx'
import styles from '../styles/schema-view.module.scss'

function actionClass(variant: string): string {
    if (variant === 'primary') return `${styles.btn} ${styles.btnPrimary}`
    if (variant === 'danger') return `${styles.btn} ${styles.btnDanger}`
    return styles.btn
}

export default function SchemaForm({
    model,
    onIntent,
    onFieldChange,
    widgets,
    texts,
    className,
}: SchemaFormProps) {
    const copy = mergeTexts(texts)
    const locked = model.readOnly

    return (
        <div className={[styles.root, className].filter(Boolean).join(' ')}>
            <header className={styles.head}>
                <div className={styles.headMain}>
                    <h2 className={styles.title}>{model.title}</h2>
                    {model.dirty && <span className={styles.dirtyBadge}>未保存</span>}
                </div>
            </header>

            <div className={styles.body}>
                {model.groups.map((group, index) => (
                    <fieldset key={group.title ?? `group-${index}`} className={styles.group}>
                        {group.title && <legend className={styles.groupTitle}>{group.title}</legend>}
                        <div className={styles.groupGrid} data-columns={model.columns}>
                            {group.fields.map((field) => {
                                const Widget = resolveWidgetComponent(field.widget, widgets)
                                return (
                                    <FieldShell key={field.name} field={field}>
                                        <Widget
                                            field={field}
                                            value={field.value}
                                            readOnly={locked || field.readOnly || field.disabled === true}
                                            onChange={(value) => onFieldChange?.(field.name, value)}
                                        />
                                    </FieldShell>
                                )
                            })}
                        </div>
                    </fieldset>
                ))}

                {model.groups.length === 0 && <div className={styles.stateBlock}>{copy.empty}</div>}
            </div>

            <footer className={styles.formFooter}>
                {model.actions.map((action) => (
                    <button
                        key={action.id}
                        type="button"
                        className={actionClass(action.variant)}
                        disabled={onIntent === undefined || action.disabled}
                        title={action.disabledReason}
                        onClick={() => onIntent?.(resolveActionIntent(action, {}), {})}
                    >
                        {action.label}
                    </button>
                ))}
            </footer>
        </div>
    )
}

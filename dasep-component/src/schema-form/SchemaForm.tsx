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
import { widgetId } from './widgets/shared.ts'
import { mergeTexts } from './texts.ts'
import FieldShell from './FieldShell.tsx'
import styles from '../styles/schema-view.module.scss'
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.schema-form")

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
    title,
    layout = 'grid',
    footerNote,
    actionsPlacement = 'footer',
    className,
}: SchemaFormProps) {
    const copy = mergeTexts(texts)
    const locked = model.readOnly

    const renderWidget = (field: (typeof model.groups)[number]['fields'][number]) => {
        const Widget = resolveWidgetComponent(field.widget, widgets)
        return (
            <Widget
                field={field}
                value={field.value}
                readOnly={locked || field.readOnly || field.disabled === true}
                onChange={(value) => onFieldChange?.(field.name, value)}
            />
        )
    }

    /* 动作条（保存 / 取消）：footer 放底部，header 上移到标题右侧，两处共用同一份按钮 */
    const actionsBar = (
        <div className={styles.formActions}>
            {model.actions.map((action) => (
                <button
                    key={action.id}
                    type="button"
                    className={actionClass(action.variant)}
                    disabled={onIntent === undefined || action.disabled}
                    title={action.disabledReason}
                    onClick={() => { if (onIntent) { const intent = resolveActionIntent(action, {}); log.info("提交表单动作", { op: "submit", where: "schema-form/SchemaForm.tsx#actionsBar", fields: { actionId: action.id, label: action.label, intent: sanitizeValue(intent) } }); onIntent(intent, {}) } }}
                >
                    {action.label}
                </button>
            ))}
        </div>
    )

    return (
        <div className={[styles.root, className].filter(Boolean).join(' ')}>
            <header className={styles.head}>
                <div className={styles.headMain}>
                    <h2 className={styles.title}>{title ?? model.title}</h2>
                    {model.dirty && <span className={styles.dirtyBadge}>未保存</span>}
                </div>
                {actionsPlacement === 'header' && (
                    /* 动作 + 高亮提示上移到标题右侧：提示与按钮同一行（不换行），水平右对齐、垂直居中 */
                    <div className={styles.headActions}>
                        {footerNote != null && <div className={styles.formNoticeHeader}>{footerNote}</div>}
                        {actionsBar}
                    </div>
                )}
            </header>

            <div className={styles.body}>
                {layout === 'rows' ? (
                    /* 编辑页：一行一个，标签靠左、控件靠右（同查看页的行排布） */
                    <div className={styles.formRows}>
                        {model.groups.flatMap((group) => group.fields).map((field) => (
                            <div key={field.name} className={styles.formRow}>
                                <label className={styles.formRowLabel} htmlFor={widgetId(field.name)}>
                                    <span className={styles.fieldName}>{field.label}</span>
                                    {field.required && <span className={styles.fieldRequired}>*</span>}
                                </label>
                                <div className={styles.formRowControl}>
                                    {renderWidget(field)}
                                    {field.help && <div className={styles.fieldHelp}>{field.help}</div>}
                                    {field.error && <div className={styles.fieldError}>{field.error}</div>}
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    model.groups.map((group, index) => (
                        <fieldset key={group.title ?? `group-${index}`} className={styles.group}>
                            {group.title && <legend className={styles.groupTitle}>{group.title}</legend>}
                            <div className={styles.groupGrid} data-columns={model.columns}>
                                {group.fields.map((field) => (
                                    <FieldShell key={field.name} field={field}>
                                        {renderWidget(field)}
                                    </FieldShell>
                                ))}
                            </div>
                        </fieldset>
                    ))
                )}

                {model.groups.length === 0 && <div className={styles.stateBlock}>{copy.empty}</div>}
            </div>

            {actionsPlacement === 'footer' && (
                <>
                    <footer className={styles.formFooter}>{actionsBar}</footer>
                    {footerNote != null && <div className={styles.formNotice}>{footerNote}</div>}
                </>
            )}
        </div>
    )
}

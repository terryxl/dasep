/**
 * 详情视图 —— 分组字段 + 动作条。
 *
 * 只读：值经 `widgetText` 按控件口径写成一行字（`select` 出枚举 label、`date` 出 `yyyy-MM-dd`、
 * 密码类出 `••••••`）。脱敏字段标一个「已脱敏」角标 —— 脱敏本身在 `buildDetailView` 里做完了，
 * 渲染层只负责提示，好让用户知道「看到的不是原文」。
 */

import type { SchemaDetailProps } from './types.ts'
import { resolveActionIntent } from './intent.ts'
import { widgetText } from './widgets/readonly.ts'
import { mergeTexts } from './texts.ts'
import FieldShell from './FieldShell.tsx'
import styles from '../styles/schema-view.module.scss'

function actionClass(variant: string): string {
    if (variant === 'primary') return `${styles.btn} ${styles.btnPrimary}`
    if (variant === 'danger') return `${styles.btn} ${styles.btnDanger}`
    return styles.btn
}

export default function SchemaDetail({ model, onIntent, texts, className }: SchemaDetailProps) {
    const copy = mergeTexts(texts)

    return (
        <div className={[styles.root, className].filter(Boolean).join(' ')}>
            <header className={styles.head}>
                <div className={styles.headMain}>
                    <h2 className={styles.title}>{model.title}</h2>
                </div>
                <div className={styles.toolbar}>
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
                </div>
            </header>

            <div className={styles.body}>
                {model.state.loading ? (
                    <div className={styles.stateBlock}>
                        <span className={styles.spinner} />
                        {copy.loading}
                    </div>
                ) : model.state.error !== undefined ? (
                    <div className={`${styles.stateBlock} ${styles.stateError}`}>
                        {copy.error}：{model.state.error}
                    </div>
                ) : model.state.empty ? (
                    <div className={styles.stateBlock}>{copy.empty}</div>
                ) : (
                    model.sections.map((section, index) => (
                        <section key={section.title ?? `section-${index}`} className={styles.section}>
                            {section.title && <h3 className={styles.sectionTitle}>{section.title}</h3>}
                            <div className={styles.sectionGrid}>
                                {section.fields.map((field) => (
                                    <FieldShell key={field.name} field={field} stacked>
                                        <span className={styles.detailValue}>
                                            {widgetText(field, field.value, copy.empty)}
                                        </span>
                                        {field.masked === true && (
                                            <span className={styles.maskedBadge}>已脱敏</span>
                                        )}
                                    </FieldShell>
                                ))}
                            </div>
                        </section>
                    ))
                )}
            </div>
        </div>
    )
}

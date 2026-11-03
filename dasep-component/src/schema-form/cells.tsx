/**
 * 单元格渲染器注册表 —— `ColumnRenderer` → 组件。
 *
 * 「列表怎么画一格」与「表单怎么编辑」是**两个面**（见 `view.types.ts` 的 `ColumnConfig` 注释），
 * 所以本文件与 `widgets/` 互不引用。
 *
 * 注册表是 `Record<ColumnRenderer, …>`：`ColumnRenderer` 新增取值时这里**编译期就会报缺键**，
 * 不会静默少一个渲染器。宿主想换实现，走 `SchemaTableProps.cellRenderers` 覆盖单个键。
 */

import type { ColumnRenderer } from '@dasep-ai/common'
import type { CellProps, CellRendererComponent } from './types.ts'
import {
    EMPTY_TEXT,
    displayBoolean,
    displayEnum,
    displayJson,
    displayText,
    formatDate,
    formatNumber,
} from './display.ts'
import styles from '../styles/schema-view.module.scss'
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.schema-cells")

/** 标签 / 徽标的语义色。 */
type Tone = 'neutral' | 'green' | 'red' | 'amber' | 'blue' | 'violet'

const TONE_CLASS: Readonly<Record<Tone, string>> = {
    neutral: styles.cellTagNeutral,
    green: styles.cellTagGreen,
    red: styles.cellTagRed,
    amber: styles.cellTagAmber,
    blue: styles.cellTagBlue,
    violet: styles.cellTagViolet,
}

/** 从 `column.props.tones` 取该值的语义色（形如 `{ available: 'green', pending: 'amber' }`）。 */
function toneOf(column: CellProps['column'], value: unknown): string {
    const tones = column.props?.tones
    if (tones && typeof tones === 'object' && !Array.isArray(tones)) {
        const tone = (tones as Record<string, unknown>)[String(value)]
        if (typeof tone === 'string' && tone in TONE_CLASS) return TONE_CLASS[tone as Tone]
    }
    return TONE_CLASS.neutral
}

function TextCell({ column, value }: CellProps) {
    return <span className={styles.cell}>{displayText(value, column.emptyText || EMPTY_TEXT)}</span>
}

function NumberCell({ column, value }: CellProps) {
    return (
        <span className={`${styles.cell} ${styles.cellNumber}`}>
            {formatNumber(value, column.format)}
        </span>
    )
}

function DateCell({ column, value }: CellProps) {
    return <span className={styles.cell}>{formatDate(value, column.format ?? 'yyyy-MM-dd HH:mm')}</span>
}

function TagCell({ column, value }: CellProps) {
    if (value === null || value === undefined || value === '') {
        return <span className={styles.cell}>{column.emptyText || EMPTY_TEXT}</span>
    }
    return (
        <span className={`${styles.cellTag} ${toneOf(column, value)}`}>
            {displayEnum(value, column.spec.enum)}
        </span>
    )
}

function BadgeCell({ column, value }: CellProps) {
    if (value === null || value === undefined || value === '') {
        return <span className={styles.cell}>{column.emptyText || EMPTY_TEXT}</span>
    }
    return (
        <span className={`${styles.cellBadge} ${toneOf(column, value)}`}>
            <span className={styles.cellBadgeDot} />
            {displayEnum(value, column.spec.enum)}
        </span>
    )
}

function BooleanCell({ value }: CellProps) {
    const text = displayBoolean(value)
    const on = text === '是'
    const off = text === '否'
    return (
        <span
            className={
                on ? `${styles.cellBool} ${styles.cellBoolOn}` : off ? `${styles.cellBool} ${styles.cellBoolOff}` : styles.cell
            }
        >
            {on ? '✓' : off ? '✗' : text}
        </span>
    )
}

function LinkCell({ column, value, onIntent, context }: CellProps) {
    const text = displayText(value, column.emptyText || EMPTY_TEXT)
    const href = typeof value === 'string' && /^(https?:|mailto:)/i.test(value) ? value : undefined
    if (!href) return <span className={styles.cell}>{text}</span>
    return (
        <a
            className={styles.cellLink}
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
                // 别连带触发整行点击
                event.stopPropagation()
                if (column.props?.openDetail !== false && onIntent) {
                    event.preventDefault()
                    log.info("单元格链接跳转详情", { op: "navigate", where: "schema-form/cells.tsx#LinkCell", fields: { href: sanitizeValue(href), column: column.name } })
                    onIntent({ kind: 'navigate', to: href }, context)
                }
            }}
        >
            {text}
        </a>
    )
}

function ImageCell({ column, value }: CellProps) {
    if (typeof value !== 'string' || value.trim() === '') {
        return <span className={styles.cell}>{column.emptyText || EMPTY_TEXT}</span>
    }
    return <img className={styles.cellImage} src={value} alt={column.label} loading="lazy" />
}

/**
 * 头像：值为 URL 时出图，否则取首字符做字母头像。
 * `column.props.imageField` 指定「同一行里装图片地址的其它字段」时优先用它。
 */
function AvatarCell({ column, value, row }: CellProps) {
    const imageField = typeof column.props?.imageField === 'string' ? column.props.imageField : undefined
    const imageValue = imageField ? row[imageField] : value
    const src = typeof imageValue === 'string' && /^(https?:|data:)/i.test(imageValue) ? imageValue : undefined
    const text = displayText(value, '')
    if (!src && !text) return <span className={styles.cell}>{column.emptyText || EMPTY_TEXT}</span>
    return (
        <span className={styles.cellAvatar} title={text}>
            {src ? <img src={src} alt="" /> : text.slice(0, 1)}
        </span>
    )
}

function ProgressCell({ column, value }: CellProps) {
    const raw = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(raw)) return <span className={styles.cell}>{column.emptyText || EMPTY_TEXT}</span>
    // 0~1 视作比值，其余按百分数
    const percent = Math.max(0, Math.min(100, raw <= 1 ? raw * 100 : raw))
    return (
        <span className={styles.cellProgress}>
            <span className={styles.cellProgressBar}>
                <span className={styles.cellProgressFill} style={{ width: `${percent}%` }} />
            </span>
            <span className={styles.cellProgressText}>{Math.round(percent)}%</span>
        </span>
    )
}

function JsonCell({ value }: CellProps) {
    if (value === null || value === undefined) return <span className={styles.cell}>{EMPTY_TEXT}</span>
    const summary = displayJson(value, 40)
    let full = summary
    try {
        full = JSON.stringify(value, null, 2) ?? summary
    } catch {
        full = summary
    }
    return (
        <details className={styles.cellJson}>
            <summary className={styles.cellJsonSummary}>{summary}</summary>
            <pre className={styles.cellJsonBody}>{full}</pre>
        </details>
    )
}

/**
 * `custom` 的兜底：渲染 `column.props.text`（若有）或原值的文本。
 *
 * 真正的自定义渲染器必须由宿主通过 `SchemaTableProps.cellRenderers` 注入 ——
 * `ColumnConfig.props` 是可序列化 JSON，塞不进函数。
 */
function CustomCell({ column, value }: CellProps) {
    const text = typeof column.props?.text === 'string' ? column.props.text : undefined
    return <span className={styles.cell}>{text ?? displayText(value, column.emptyText || EMPTY_TEXT)}</span>
}

/** 内置注册表：键必须覆盖 `ColumnRenderer` 的全部取值。 */
export const CELL_RENDERERS: Readonly<Record<ColumnRenderer, CellRendererComponent>> = {
    text: TextCell,
    number: NumberCell,
    date: DateCell,
    tag: TagCell,
    badge: BadgeCell,
    boolean: BooleanCell,
    link: LinkCell,
    image: ImageCell,
    avatar: AvatarCell,
    progress: ProgressCell,
    json: JsonCell,
    custom: CustomCell,
}

/** 取渲染器：宿主覆盖 > 内置 > 文本兜底。 */
export function resolveCellRenderer(
    renderer: ColumnRenderer,
    overrides?: Partial<Record<string, CellRendererComponent>>,
): CellRendererComponent {
    return overrides?.[renderer] ?? CELL_RENDERERS[renderer] ?? TextCell
}

export type { CellProps }

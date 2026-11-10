/**
 * QuestionOverlay —— 通用「选择确认」弹层（模型任务中途提问 + 越权授权审批共用）。
 *
 * ## 视觉口径
 *
 * 一张**整块覆盖输入区**的编号卡：标题（即题干）+ 说明行 + `① ② ③` 徽章选项
 * （高亮行带 →、行间细分隔线）+ 「✎ 其他补充…」+ 右上 `‹ n/N › ✕`。
 * 参照 Claude Code / CodeBuddy 风格的询问卡；配色全部消费壳的 CSS 变量，不引入新主题。
 *
 * ## 定位由调用方给
 *
 * 默认 `placement='overlay'`：根节点 `position:absolute`，必须由调用方挂在
 * `position:relative` 的输入容器里（主程序 `chat.composerWrap`、数字员工
 * `ChatComposer` 的 `.chatComposerWrap`）。`min-height:100%` 至少盖满输入框。
 * `placement='inline'`：普通文档流卡片，用于没有输入容器的场景（多选模式下
 * 输入区被消息选择条替换时，审批条只能内联渲染）。
 *
 * 两个来源同时挂起时，调用方给优先级高的那个传 `elevated`（z-index 更高）；
 * 授权审批 fail-closed 且 120s 超时，故走 elevated。
 *
 * ## 数据源无关
 *
 * 组件只认 {@link AskRequest}，不认 RPC / 会话 / 业务。真实链路
 * （DSH `ask_user_question` → host answerer → `dasep/user-question/pending` 轮询）
 * 在 `store/userQuestionStore.ts`；越权审批链路在
 * `chat-view/components/chat/PermissionAskBar.tsx`（把 approval pending 映射成
 * AskRequest 复用本组件）。想直接弹也可以调 `requestAsk()`。
 *
 * ## 交互
 *
 * - 单选：点一行选中，行尾 → / Enter / 底部「确认」提交；`clickToSubmit` 时点行直接提交；
 * - 多选：点一行切换选中，需点「确认」；
 * - 自由输入：底部「✎ 其他补充…」按需展开 textarea（Enter 提交、Shift+Enter 换行）；
 * - 多题：右上 ‹ › 翻页，逐题收答案，最后一题才提交；
 * - 键盘：↑/↓ 移动高亮、数字 1~9 直选、Enter 确认、Esc 跳过（仅传了 onSkip 时）；
 * - 出现时把焦点移到弹层根节点，避免键盘仍落在被盖住的 textarea 上。
 */
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from 'react'
import styles from './QuestionOverlay.module.scss'

/** 一个候选项。形状与 dasep-common `UserQuestionOption` 一致（结构兼容，前端不值导入 common）。 */
export interface AskOption {
    label: string
    description?: string
}

/** 一道题。字段对齐 vendor `AskUserQuestionItem`（multi_select 已归一成 multiSelect）。 */
export interface AskQuestion {
    id: string
    question: string
    header?: string
    detail?: string
    options?: AskOption[]
    multiSelect?: boolean
}

/** 一道题的答案。 */
export interface AskAnswerItem {
    id: string
    selected: string[]
    custom?: string
}

/** 一次问询的完整答案。 */
export interface AskAnswer {
    answers: AskAnswerItem[]
}

/** 弹层的输入契约：一条挂起问询。 */
export interface AskRequest {
    /** 唯一 id（提交 / 跳过时回传给数据源）。 */
    id: string
    /** 归属会话（可选，仅用于展示与归属校验）。 */
    sessionId?: string
    /** 卡片标题；缺省用当前题的 `question`（截图里标题就是题干，不重复一行）。 */
    title?: string
    /** 标题下的说明行（可放路径、命令、原因）。 */
    description?: string
    /** 说明行用等宽字体 + 单行截断（命令 / 路径类文本）。 */
    descriptionMono?: boolean
    questions: AskQuestion[]
    /** 失效时刻（epoch ms），有则显示倒计时。 */
    expiresAt?: number
}

/** 提交 / 跳过的结果（与 dasep-common UserQuestionRespondResult 形状一致）。 */
export interface AskRespondResult {
    ok: boolean
    consumed: boolean
    reason?: 'not-found' | 'session-mismatch' | 'bad-args' | 'expired'
    error?: string
}

export interface QuestionOverlayProps {
    /** null = 不渲染（调用方常驻挂载即可）。换 id 会重置全部编辑态。 */
    request: AskRequest | null
    /** 提交答案（可 async，组件会显示提交中）。 */
    onAnswer: (answer: AskAnswer) => unknown
    /** 跳过 / 稍后；不传则隐藏 ✕、Esc 不跳过（审批条用：没有「跳过」语义）。 */
    onSkip?: () => unknown
    /** 外部提交中（锁按钮防重复点）。 */
    submitting?: boolean
    /** 覆盖定位用的附加类名（不同页面容器 padding 不同时可微调）。 */
    className?: string
    /** 是否显示「✎ 其他补充…」自由输入，默认 true。 */
    customEnabled?: boolean
    /** 是否显示右上 ‹ n/N › 翻页，默认 true。 */
    pager?: boolean
    /** 底部补充说明（小字；倒计时、作用域、排队提示等由调用方给）。 */
    footerNote?: ReactNode
    /** overlay = 绝对定位覆盖输入区；inline = 普通文档流卡片。默认 overlay。 */
    placement?: 'overlay' | 'inline'
    /** 单选题点行直接提交（审批条：选项是「允许 / 拒绝」动作，不该再点一次确认）。 */
    clickToSubmit?: boolean
    /** 抬高层级：同一输入区可能同时有问询与审批两个弹层时用。 */
    elevated?: boolean
}

/** 推荐项后缀（vendor 会把 "(Recommended)" 拼在 label 后），展示时剥掉并加标记。 */
const RECOMMENDED_RE = /\s*\(Recommended\)\s*$/i

function splitLabel(raw: string): { label: string; recommended: boolean } {
    const recommended = RECOMMENDED_RE.test(raw)
    return { label: raw.replace(RECOMMENDED_RE, ''), recommended }
}

export default function QuestionOverlay({
    request,
    onAnswer,
    onSkip,
    submitting = false,
    className,
    customEnabled = true,
    pager = true,
    footerNote,
    placement = 'overlay',
    clickToSubmit = false,
    elevated = false,
}: QuestionOverlayProps) {
    const [qIndex, setQIndex] = useState(0)
    const [selected, setSelected] = useState<Record<string, string[]>>({})
    const [custom, setCustom] = useState<Record<string, string>>({})
    const [customOpen, setCustomOpen] = useState(false)
    const [active, setActive] = useState(0)
    const [busy, setBusy] = useState(false)
    const [now, setNow] = useState(() => Date.now())
    const rootRef = useRef<HTMLDivElement>(null)
    const customRef = useRef<HTMLTextAreaElement>(null)

    const requestId = request?.id ?? null
    const questions = useMemo(() => request?.questions ?? [], [request])

    // 换一条问询 = 全新一轮：所有编辑态归零（同 id 反复渲染不清）。
    useEffect(() => {
        setQIndex(0)
        setSelected({})
        setCustom({})
        setCustomOpen(false)
        setActive(0)
        setBusy(false)
    }, [requestId])

    // 出现时抢焦点：底层 textarea 已不可见，键盘不该继续往那里打字。
    useEffect(() => {
        if (requestId !== null) rootRef.current?.focus()
    }, [requestId])

    useEffect(() => {
        if (customOpen) customRef.current?.focus()
    }, [customOpen])

    useEffect(() => {
        if (request?.expiresAt === undefined) return
        const t = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(t)
    }, [request?.expiresAt])

    const question: AskQuestion | undefined = questions[Math.min(qIndex, Math.max(0, questions.length - 1))]
    const options = question?.options ?? []
    const multi = question?.multiSelect === true
    const currentSelected = question ? (selected[question.id] ?? []) : []
    const currentCustom = question ? (custom[question.id] ?? '') : ''
    const isLast = qIndex >= questions.length - 1
    const locked = submitting || busy

    const toggle = useCallback((label: string) => {
        if (question === undefined || locked) return
        setSelected((prev) => {
            const cur = prev[question.id] ?? []
            if (multi) {
                return { ...prev, [question.id]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
            }
            return { ...prev, [question.id]: [label] }
        })
    }, [question, multi, locked])

    /** override 用于「点行直接提交」：setState 异步，答案必须显式带上刚点的那一项。 */
    const buildAnswer = useCallback((override?: { id: string; labels: string[] }): AskAnswer => ({
        answers: questions.map((q) => {
            const picked = override?.id === q.id ? override.labels : (selected[q.id] ?? [])
            const text = (custom[q.id] ?? '').trim()
            return {
                id: q.id,
                selected: [...picked],
                ...(text !== '' ? { custom: text } : {}),
            }
        }),
    }), [questions, selected, custom])

    const submit = useCallback((override?: { id: string; labels: string[] }) => {
        if (locked) return
        setBusy(true)
        Promise.resolve(onAnswer(buildAnswer(override))).finally(() => setBusy(false))
    }, [locked, onAnswer, buildAnswer])

    const next = useCallback(() => {
        if (locked) return
        if (isLast) submit()
        else {
            setQIndex((i) => i + 1)
            setActive(0)
            setCustomOpen(false)
        }
    }, [locked, isLast, submit])

    const skip = useCallback(() => {
        if (locked || onSkip === undefined) return
        setBusy(true)
        Promise.resolve(onSkip()).finally(() => setBusy(false))
    }, [locked, onSkip])

    const pickOption = useCallback((label: string) => {
        if (question === undefined || locked) return
        // 审批卡：选项就是动作，点行直接放行/拒绝。
        if (clickToSubmit && !multi) {
            submit({ id: question.id, labels: [label] })
            return
        }
        // 询问卡：点行只选中（可改选、可反悔），提交交给行尾 → / Enter / 底部确认。
        // 早期版本这里直接 next() 会一点击就把答案回给模型，误点无法撤回。
        toggle(label)
    }, [question, locked, clickToSubmit, multi, submit, toggle])

    const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (locked) return
        if (e.key === 'Escape') {
            if (onSkip === undefined) return
            e.preventDefault()
            e.stopPropagation()
            skip()
            return
        }
        if (e.key === 'ArrowDown' && options.length > 0) {
            e.preventDefault()
            setActive((i) => (i + 1) % options.length)
            return
        }
        if (e.key === 'ArrowUp' && options.length > 0) {
            e.preventDefault()
            setActive((i) => (i - 1 + options.length) % options.length)
            return
        }
        if (/^[1-9]$/.test(e.key) && options.length > 0) {
            const hit = options[Number(e.key) - 1]
            if (hit !== undefined) {
                e.preventDefault()
                setActive(Number(e.key) - 1)
                pickOption(hit.label)
            }
            return
        }
        if (e.key === 'Enter') {
            e.preventDefault()
            if (!isLast) { next(); return }
            // 最后一题：显式带上本轮选中的项再提交。不能先 toggle() 再 submit() ——
            // setState 异步，buildAnswer 会读到旧值、把空答案回给模型。
            const labels = currentSelected.length > 0
                ? currentSelected
                : (currentCustom.trim() === '' && options.length > 0
                    ? [options[Math.min(active, options.length - 1)]!.label]
                    : [])
            submit({ id: question?.id ?? '', labels })
        }
    }

    if (request === null || question === undefined) return null

    // 标题即题干：调用方给了 title 就不再重复渲染一道题干（截图里只有一行加粗问题）。
    const title = request.title ?? question.question ?? '需要你确认一下'
    const remain = request.expiresAt !== undefined ? Math.max(0, Math.ceil((request.expiresAt - now) / 1000)) : null
    const safeActive = options.length === 0 ? 0 : Math.min(active, options.length - 1)
    const hasSelection = currentSelected.length > 0 || currentCustom.trim() !== ''
    const showFooter = multi || questions.length > 1 || footerNote !== undefined || (!clickToSubmit && hasSelection)
    // 「点行即提交」的形态（越权审批）不该再摆一个「确认」：选项是动作而非待确认的草稿，
    // 多一个按钮只会让人以为还要再点一次，甚至提交出空答案。
    const showFooterActions = !clickToSubmit && (multi || questions.length > 1 || hasSelection)
    const rootClass = [
        placement === 'inline' ? styles.inline : styles.overlay,
        ...(elevated ? [styles.elevated] : []),
        ...(className !== undefined ? [className] : []),
    ].join(' ')

    return (
        <div
            ref={rootRef}
            className={rootClass}
            role="dialog"
            aria-modal={placement === 'overlay' ? 'true' : undefined}
            aria-label={title}
            tabIndex={-1}
            onKeyDown={onKeyDown}
        >
            <div className={styles.card}>
                <div className={styles.head}>
                    <div className={styles.headText}>
                        <div className={styles.title}>{title}</div>
                        {request.description !== undefined && request.description !== '' && (
                            <div
                                className={`${styles.description} ${request.descriptionMono === true ? styles.descriptionMono : ''}`}
                                title={request.description}
                            >
                                {request.description}
                            </div>
                        )}
                        {question.header !== undefined && question.header !== '' && (
                            <span className={styles.headerChip}>{question.header}</span>
                        )}
                    </div>
                    <div className={styles.headOps}>
                        {remain !== null && <span className={styles.countdown}>{remain}s</span>}
                        {pager && (
                            <div className={styles.pager}>
                                <button
                                    type="button"
                                    className={styles.pagerArrow}
                                    aria-label="上一题"
                                    disabled={qIndex === 0 || locked}
                                    onClick={() => { setQIndex((i) => Math.max(0, i - 1)); setActive(0); setCustomOpen(false) }}
                                >
                                    ‹
                                </button>
                                <span className={styles.pagerText}>{qIndex + 1} / {questions.length}</span>
                                <button
                                    type="button"
                                    className={styles.pagerArrow}
                                    aria-label="下一题"
                                    disabled={isLast || locked}
                                    onClick={() => { setQIndex((i) => i + 1); setActive(0); setCustomOpen(false) }}
                                >
                                    ›
                                </button>
                            </div>
                        )}
                        {onSkip !== undefined && (
                            <button type="button" className={styles.close} aria-label="跳过" title="跳过（Esc）" onClick={skip}>✕</button>
                        )}
                    </div>
                </div>

                <div className={styles.body}>
                    {question.detail !== undefined && question.detail !== '' && (
                        <div className={styles.detail}>{question.detail}</div>
                    )}

                    {options.length > 0 && (
                        <div className={styles.options} role={multi ? 'group' : 'radiogroup'} aria-label={title}>
                            {options.map((opt, i) => {
                                const { label, recommended } = splitLabel(opt.label)
                                const on = currentSelected.includes(opt.label)
                                const highlighted = i === safeActive
                                return (
                                    <div
                                        key={`${opt.label}-${i}`}
                                        className={`${styles.optionRow} ${on ? styles.optionOn : ''} ${highlighted && !on ? styles.optionHover : ''}`}
                                    >
                                        <button
                                            type="button"
                                            className={styles.optionMain}
                                            role={multi ? 'checkbox' : 'radio'}
                                            aria-checked={on}
                                            onClick={() => pickOption(opt.label)}
                                            onMouseEnter={() => setActive(i)}
                                        >
                                            <span className={styles.optionIndex}>{i + 1}</span>
                                            <span className={styles.optionLabelWrap}>
                                                <span className={styles.optionLabel}>{label}</span>
                                                {recommended && <span className={styles.recommended}>推荐</span>}
                                                {opt.description !== undefined && opt.description !== '' && (
                                                    <span className={styles.optionHint}>{opt.description}</span>
                                                )}
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.optionGo}
                                            aria-label={`选择「${label}」并继续`}
                                            title="选择并继续"
                                            onClick={() => {
                                                if (clickToSubmit && !multi) {
                                                    submit({ id: question.id, labels: [opt.label] })
                                                    return
                                                }
                                                // 显式带上本行 label：不依赖 toggle 的 setState 已落地。
                                                const labels = multi
                                                    ? (on ? currentSelected : [...currentSelected, opt.label])
                                                    : [opt.label]
                                                if (isLast) submit({ id: question.id, labels })
                                                else { toggle(opt.label); next() }
                                            }}
                                        >
                                            →
                                        </button>
                                    </div>
                                )
                            })}
                        </div>
                    )}

                    {customEnabled && (
                        <div className={styles.customRow}>
                            {customOpen || currentCustom !== '' ? (
                                <textarea
                                    ref={customRef}
                                    className={styles.customInput}
                                    value={currentCustom}
                                    placeholder="输入自定义内容…（Enter 提交，Shift+Enter 换行）"
                                    rows={1}
                                    onChange={(e) => setCustom((prev) => ({ ...prev, [question.id]: e.target.value }))}
                                    onKeyDown={(e) => {
                                        // textarea 自己吃掉 Enter：提交答案而不是被根节点当成「选中高亮项」。
                                        if (e.key === 'Enter' && !e.shiftKey) {
                                            e.preventDefault()
                                            e.stopPropagation()
                                            if (clickToSubmit && !multi) submit({ id: question.id, labels: [] })
                                            else next()
                                        }
                                        if (e.key === 'Escape') {
                                            e.preventDefault()
                                            e.stopPropagation()
                                            if (onSkip !== undefined) skip()
                                        }
                                    }}
                                />
                            ) : (
                                <button type="button" className={styles.customToggle} onClick={() => setCustomOpen(true)}>
                                    <span className={styles.customIcon} aria-hidden="true">✎</span>
                                    其他补充…
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {showFooter && (
                    <div className={styles.footer}>
                        <div className={styles.footerNote}>
                            {footerNote}
                            {onSkip !== undefined && <span className={styles.keyHint}>Esc 跳过</span>}
                        </div>
                        {showFooterActions && (
                            <div className={styles.footerRight}>
                                {!isLast && (
                                    <button type="button" className={styles.ghost} onClick={() => { setQIndex((i) => Math.max(0, i - 1)); setActive(0) }} disabled={qIndex === 0 || locked}>上一题</button>
                                )}
                                {(multi || isLast) && (
                                    <button type="button" className={styles.primary} onClick={() => (isLast ? submit() : next())} disabled={locked}>
                                        {locked ? '提交中…' : isLast ? '确认' : '下一题'}
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    )
}

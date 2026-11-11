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
 * - 单选（默认「即时回复」）：点一行 = 直接把该选项回给模型；最后一题之前点行 =
 *   记住本题答案并自动翻到下一题；行尾 → 同义。不再有底部「确认」按钮；
 * - 多选：点一行切换勾选，点行尾 → 提交本题（多选无法「点一下就定」）；
 * - 自由输入：底部「✎ 其他补充…」展开 textarea，Enter 直接发送、Shift+Enter 换行；
 *   IME 组字期间的 Enter 只选字、不提交；输入框内的按键不会触发卡片快捷键；
 * - 多题：右上 ‹ › 翻页，逐题收答案，最后一题才提交；
 * - 键盘：↑/↓ 移动高亮、数字 1~9 直选、Enter 提交当前高亮/输入、Esc 跳过（仅传了 onSkip 时）；
 * - `clickToSubmit={false}` 可回退到旧的「选中 + 底部确认」两段式（默认 true）；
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
    /**
     * 即时回复（默认 true）：单选题点行直接回给模型、自定义输入回车直接发送、
     * 隐藏底部「确认」按钮。越权审批传 true 是因为「允许 / 拒绝」本身就是动作。
     * 显式传 false 回退到旧的「点行选中 → 底部确认」两段式。
     */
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
    clickToSubmit = true,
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

    /**
     * 点选项行主体。即时回复是默认形态：最后一题直接回给模型，前面各题先记答案再翻页。
     * 多选仍只切换勾选（一次点击不足以定下多个答案），提交走行尾 →；
     * 显式 `clickToSubmit={false}` 时回到旧的「只选中，等底部确认」。
     */
    const pickOption = useCallback((label: string) => {
        if (question === undefined || locked) return
        if (!clickToSubmit || multi) {
            toggle(label)
            return
        }
        if (isLast) {
            submit({ id: question.id, labels: [label] })
            return
        }
        // 多题：把本题答案写进 state 再翻页，最后一题提交时 buildAnswer 统一回收。
        setSelected((prev) => ({ ...prev, [question.id]: [label] }))
        next()
    }, [question, locked, clickToSubmit, multi, isLast, submit, toggle, next])

    /** 行尾 →：把本行收作本题答案并推进；最后一题即提交。多选靠它结束勾选。 */
    const goOption = useCallback((label: string, on: boolean) => {
        if (question === undefined || locked) return
        const labels = multi
            ? (on ? currentSelected : [...currentSelected, label])
            : [label]
        if (isLast) {
            submit({ id: question.id, labels })
            return
        }
        if (!clickToSubmit) {
            toggle(label)
            next()
            return
        }
        setSelected((prev) => ({ ...prev, [question.id]: labels }))
        next()
    }, [question, locked, multi, currentSelected, isLast, submit, clickToSubmit, toggle, next])

    const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (locked) return
        // textarea / input 里的按键属于「打字」，不能触发卡片的数字直选、Enter 提交等快捷键。
        // 否则在「其他补充…」里敲个 1 就会把第 1 个选项直接回给模型。
        const target = e.target as HTMLElement | null
        if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement || target?.isContentEditable === true) return
        // IME 组字（中文拼音选字）时的 Enter 只该选字，不该提交。
        if (e.nativeEvent.isComposing) return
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
            if (!isLast) {
                // 未选中时把高亮项记为本题答案，避免翻页后该题空答。
                if (currentSelected.length === 0 && currentCustom.trim() === '' && options.length > 0 && question !== undefined) {
                    const label = options[Math.min(active, options.length - 1)]!.label
                    setSelected((prev) => ({ ...prev, [question.id]: [label] }))
                }
                next()
                return
            }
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
    // 即时回复形态（默认）不摆「确认」：点行 / 回车已经把答案发出去了，多一个按钮
    // 只会让人以为还要再点一次，甚至提交出空答案。仅旧两段式（clickToSubmit=false）保留。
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
                                            aria-label={multi ? `提交「${label}」等勾选项` : `选择「${label}」并继续`}
                                            title={multi ? '提交勾选项' : '选择并继续'}
                                            onClick={() => goOption(opt.label, on)}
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
                                    placeholder="输入自定义内容…（Enter 直接发送，Shift+Enter 换行）"
                                    rows={1}
                                    onChange={(e) => setCustom((prev) => ({ ...prev, [question.id]: e.target.value }))}
                                    onKeyDown={(e) => {
                                        // 输入框里的按键一律不冒泡：根节点的数字直选 / Enter 提交
                                        // 会把「打字」误判成「选了某个选项」。
                                        e.stopPropagation()
                                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                            e.preventDefault()
                                            // 最后一题 = 直接发送（答案含本次输入的 custom）；
                                            // 前面各题 = 收下本题输入并翻到下一题。
                                            // 空输入且无任何勾选时不发空答案，避免误按 Enter 把问题答掉。
                                            if (!isLast || currentCustom.trim() !== '' || currentSelected.length > 0) next()
                                        }
                                        if (e.key === 'Escape') {
                                            e.preventDefault()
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
                            {clickToSubmit && multi && <span className={styles.keyHint}>勾选后点行尾 → 提交</span>}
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

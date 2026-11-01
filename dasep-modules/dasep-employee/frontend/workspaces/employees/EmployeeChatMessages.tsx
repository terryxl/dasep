/**
 * EmployeeChatMessages —— 数字员工单聊的「微信式」消息渲染（dasep-employee 模块内自研）。
 *
 * 为什么不复用壳 ChatHistory：壳 ChatHistory 与「新建任务」共用，且该组件 1700+ 行、内部耦合重；
 * 数字员工要的呈现（每条 AI 消息 = 头像 + 名字头行、@ 悬浮/点击、悬浮显隐的内联按钮行、
 * 「思考执行中…」瞬态）与新建任务诉求不同。把这块单独放模块，**新建任务（Chat.tsx）完全不引用本组件**，
 * 改动零波及。
 *
 * 复用：富文本走 `@dasep-ai/component` 的 `MarkdownText`；
 * 引用块走 `@dasep-ai/common` 的 `splitQuotes` —— 与「新建任务」同一个编解码器：
 * 发送侧 `encodeQuotes` 拼出的 `<quote>` 在这里被拆成「引用卡 + 正文」，气泡里不会露出标签原文。
 *
 * 呈现要点（员工模式，2026-10-30 定版）：
 *  - AI（左侧）消息：头像 + 名字头行，**时间紧跟名字**（同行、同一基线）；按钮行**默认隐藏**，
 *    鼠标移到名字那行才内联显示 —— 只有两颗：**复制 / 引用回复**
 *    （没有「更多」菜单、没有赞踩收藏、没有重新生成）。
 *  - 头像缺失时渲染默认头像，保证每条左侧消息版面一致。
 *  - 「思考执行中…」仅在员工正在回复（working）时显示在正文上方，回复结束即隐藏。
 *  - 用户（右侧）消息：右侧气泡 + 时间；该条若带引用，气泡内先渲染引用卡再跟正文。
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ICONS, MarkdownText, McpUiRenderer, type MockUiDefinition } from '@dasep-ai/component'
import { splitQuotes, type QuoteRef } from '@dasep-ai/common'
import styles from './chat-messages.module.scss'

/** 本组件只用到 ChatMessage 的最小子集（结构兼容 useChatSession 的 ChatMessage）。 */
interface ChatMsg {
  id: string
  messageId: string | null
  role: 'user' | 'ai'
  text: string
  at: Date
  seq: number | null
  attachments?: ReadonlyArray<{ kind: 'file' | 'image'; name: string }>
  /** MCP-UI 挂载点：本轮 AI 消息执行过命中 mock 注册表的工具时，由 ChatPanel 投影后附加；无则 null。 */
  mockUi?: MockUiDefinition | null
}

/** 引用条跳转请求（由 ChatPanel 的引用条点击发起，token 变化即触发一次定位）。 */
export interface QuoteJumpRequest {
  seq: number | null
  messageId: string | null
  token: number
}

interface EmployeeChatMessagesProps {
  messages: ReadonlyArray<ChatMsg>
  sessionId: string | null
  /** 是否有正在进行的流式轮次（提交后 → true）。 */
  working: boolean
  /** 是否有更早消息可加载。 */
  hasMore: boolean
  loadingMore?: boolean
  /** 会话打开状态。 */
  status?: 'idle' | 'loading' | 'ready' | 'error'
  /** 打开/流错误文案。 */
  error?: string | null
  /** 最近一次提交未产出回复的用户文本（超时后可重试）。 */
  retryableText?: string | null
  /** 加载更早消息。 */
  onLoadMore: () => void
  /** 打开历史失败后重新 follow。 */
  onRetryOpen?: () => void
  /** 重试最近一次提交。 */
  onRetryLastMessage?: () => void
  /** 执行者（数字员工）展示名。 */
  executorName: string
  /** 执行者头像（已带 chatAvatar 样式的 ReactNode）；缺省时用默认头像兜底。 */
  executorAvatar?: ReactNode
  /** 点击头像/名字 →「@ 员工」追加到输入框。 */
  onMention: (name: string) => void
  /** 引用回复 → 交给 ChatPanel 挂到输入盒上沿的引用条。 */
  onQuote?: (q: QuoteRef) => void
  /** 从引用条点回原消息：按 seq（优先）/ messageId 定位并闪一下。 */
  jump?: QuoteJumpRequest | null
}

/** 默认头像（无人形图标可用时的兜底）：保证每条左侧消息都有头像块，版面一致。 */
function DefaultAvatar() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="8.5" r="4" />
      <path d="M4.5 21c0-3.8 3.4-5.7 7.5-5.7s7.5 1.9 7.5 5.7" />
    </svg>
  )
}

/** 头像节点：有则原样用，无（null/undefined/空串/false）则给默认头像块。 */
function resolveAvatar(node: ReactNode): ReactNode {
  if (node === null || node === undefined || node === false || node === '') {
    return (
      <span className={styles.avatarFallback}>
        <DefaultAvatar />
      </span>
    )
  }
  return node
}

function timeLabel(at: Date): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 单条消息组件（memo 隔离，流式时不整窗重渲染）。
 * 交互回调按 messageId 稳定化交给 memo，避免每条消息因父级回调变化而重渲染。
 */
const MessageRow = memo(function MessageRow({
  msg,
  showHead,
  executorName,
  executorAvatar,
  onMention,
  onQuote,
  showThinking,
}: {
  msg: ChatMsg
  /** 连续 AI 消息是否为组首（组首才显示「头像+名字」头行，组内后续只留 hover 操作行）。 */
  showHead: boolean
  executorName: string
  executorAvatar: ReactNode
  onMention: (name: string) => void
  onQuote?: (q: QuoteRef) => void
  showThinking: boolean
}) {
  const [copied, setCopied] = useState(false)
  const isUser = msg.role === 'user'

  /**
   * 引用块拆解：用户发的消息里可能带着 `<quote …>`（发送时由 ChatPanel 用 encodeQuotes 拼进去），
   * 这里拆成「引用卡 + 正文」再渲染，否则气泡里会露出标签原文。
   * 纯函数、无 IO，直接每次渲染调用即可（外层 memo 已经把无变化的消息挡住了）。
   */
  const parsed = splitQuotes(msg.text)

  /** 定位锚点：seq 优先（`m:<seq>`），退而用 messageId。ChatPanel 的引用条跳转按这两种选择器找。 */
  const anchor = {
    'data-mid': msg.seq !== null ? `m:${msg.seq}` : undefined,
    'data-msgid': msg.messageId ?? undefined,
  }

  const copy = () => {
    // 剪贴板只给正文（别把 <quote> 标签喂给外部编辑器）
    navigator.clipboard?.writeText(parsed.body !== '' ? parsed.body : msg.text).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      },
      () => {},
    )
  }

  if (isUser) {
    return (
      <div className={styles.userRow} {...anchor}>
        <div className={styles.userBubble}>
          {parsed.quotes.length > 0 && (
            <div className={styles.userQuotes}>
              {parsed.quotes.map((q, i) => (
                <div key={`${q.seq ?? q.messageId ?? 'q'}-${i}`} className={styles.quoteChip}>
                  <span className={styles.quoteChipName}>
                    {q.sourceLabel ?? (q.role === 'ai' ? executorName : '我')}
                  </span>
                  <span className={styles.quoteChipText}>{q.excerpt}</span>
                </div>
              ))}
            </div>
          )}
          {parsed.body !== '' ? <MarkdownText text={parsed.body} linkFiles={false} /> : null}
        </div>
        <div className={styles.userMeta}>{timeLabel(msg.at)}</div>
      </div>
    )
  }

  return (
    <div className={styles.aiRow} {...anchor}>
      {/* 左侧头像（点击 = @ 员工） */}
      <span
        className={styles.aiAvatar}
        role="button"
        tabIndex={0}
        title="点击 @TA"
        onClick={() => onMention(executorName)}
        onKeyDown={(e) => e.key === 'Enter' && onMention(executorName)}
      >
        {executorAvatar}
      </span>
      <div className={styles.aiMain}>
        {/* 名字头行（组首）：名字 → 时间 → （悬浮时）按钮行；点击名字/头像即 @ 到输入框。
            组内后续条目不重复名字头行（对齐「新建任务」聊天页的轮次分组口径：一轮只报一次名），
            只留一条 hover 本条才浮现的操作行（时间 + 复制/引用），平时隐占位不显。 */}
        {showHead ? (
          <div className={styles.aiHead}>
            <span
              className={styles.aiName}
              title="点击 @TA"
              onClick={() => onMention(executorName)}
            >
              {executorName}
            </span>
            <span className={styles.aiTime}>{timeLabel(msg.at)}</span>
            <div className={styles.aiActions}>
              <button type="button" className={styles.aiAct} data-tip={copied ? '已复制' : '复制'} aria-label="复制" onClick={copy}>
                {ICONS['copy']}
              </button>
              <button
                type="button"
                className={styles.aiAct}
                data-tip="引用回复"
                aria-label="引用回复"
                onClick={() =>
                  onQuote?.({ messageId: msg.messageId ?? '', seq: msg.seq ?? null, role: 'ai', text: msg.text })
                }
              >
                {ICONS['reply']}
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.aiHeadSub}>
            <span className={styles.aiTime}>{timeLabel(msg.at)}</span>
            <div className={styles.aiActions}>
              <button type="button" className={styles.aiAct} data-tip={copied ? '已复制' : '复制'} aria-label="复制" onClick={copy}>
                {ICONS['copy']}
              </button>
              <button
                type="button"
                className={styles.aiAct}
                data-tip="引用回复"
                aria-label="引用回复"
                onClick={() =>
                  onQuote?.({ messageId: msg.messageId ?? '', seq: msg.seq ?? null, role: 'ai', text: msg.text })
                }
              >
                {ICONS['reply']}
              </button>
            </div>
          </div>
        )}
        {/* 思考执行瞬态：仅在流式/working 时显示，结束即隐藏 */}
        {showThinking && (
          <div className={styles.thinking}>
            <span className={styles.thinkingDot} />
            回复中…
          </div>
        )}
        {/* 正文气泡 */}
        <div className={styles.aiBubble}>
          {msg.text ? <MarkdownText text={msg.text} linkFiles={false} /> : null}
        </div>
        {/* MCP-UI（mock 阶段）：本轮执行过命中 mock 注册表的工具 → 在正文后附加交互面板。
            受「设置 · 通用 · 聊天页面表单展示模式」控制（默认折叠），与任务对话页同款；群聊为纯文本无工具源、不会命中。
            任务列表卡片自带 defaultExpanded（内容即结果，不受折叠偏好影响）。 */}
        {msg.mockUi && (
          <div style={{ marginTop: 10 }}>
            <McpUiRenderer
              toolName={msg.mockUi.toolName}
              html={msg.mockUi.html}
              toolInput={msg.mockUi.toolInput}
              defaultExpanded={msg.mockUi.defaultExpanded}
            />
          </div>
        )}
        {/* 附件（如有） */}
        {msg.attachments && msg.attachments.length > 0 && (
          <div className={styles.aiAttachments}>
            {msg.attachments.map((a, i) => (
              <span key={i} className={styles.aiAttach}>
                {a.kind === 'image' ? '🖼️' : '📎'} {a.name}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}, (prev, next) => {
  return (
    prev.msg === next.msg &&
    prev.showHead === next.showHead &&
    prev.executorName === next.executorName &&
    prev.executorAvatar === next.executorAvatar &&
    prev.showThinking === next.showThinking &&
    prev.onMention === next.onMention &&
    prev.onQuote === next.onQuote
  )
})

export default function EmployeeChatMessages(props: EmployeeChatMessagesProps) {
  const {
    messages,
    working,
    hasMore,
    loadingMore,
    status,
    error,
    retryableText,
    onLoadMore,
    onRetryOpen,
    onRetryLastMessage,
    executorName,
    executorAvatar,
    onMention,
    onQuote,
    jump,
  } = props

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)
  /** 「回到底部」浮动钮显隐（滚离底部 > 24px 出现，与壳 ChatHistory 同口径）。 */
  const [showDown, setShowDown] = useState(false)

  /** 头像节点一次性解析（缺省 → 默认头像）：身份稳定，memo 行才不会被无谓重渲染。 */
  const avatarNode = useMemo(() => resolveAvatar(executorAvatar), [executorAvatar])

  /**
   * 可见消息：过滤「空 AI 定稿条目」（无正文/无附件/无 mockUi —— DSH 一轮里的纯工具回合中间壳）。
   * 这类条目一轮可能产出多条，照渲染就是「头像+名字」空行连刷（2026-10-31 用户截图），
   * 与「新建任务」聊天页按轮次分组的口径不符。**末尾一条保留**：working 时瞬态要挂在它上面。
   */
  const visible = useMemo(() => {
    let lastAi = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === 'ai') {
        lastAi = i
        break
      }
    }
    return messages.filter((m, i) => {
      if (m.role !== 'ai' || i === lastAi) return true
      return m.text !== '' || (m.attachments?.length ?? 0) > 0 || !!m.mockUi
    })
  }, [messages])

  /** 可见列表里的最后一条 AI 消息下标（「回复中…」瞬态只挂在这一条上）。 */
  let lastAiIndex = -1
  for (let i = visible.length - 1; i >= 0; i--) {
    if (visible[i]!.role === 'ai') {
      lastAiIndex = i
      break
    }
  }

  // 自动滚底（用户在近底部时）；加载更早 / 跳转定位时保持不动。
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !nearBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [messages])

  /** 滚动：更新贴底标记 + 「回到底部」显隐（照抄壳 ChatHistory：dist > 24 出现）。 */
  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    nearBottomRef.current = dist < 60
    setShowDown(dist > 24)
  }

  /** 点「回到底部」= 平滑滚回底部，并恢复贴底跟随。 */
  const toBottom = () => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    nearBottomRef.current = true
    setShowDown(false)
  }

  // 打开会话：定位到底部。
  useEffect(() => {
    if (status !== 'ready') return
    const el = scrollRef.current
    if (el) {
      nearBottomRef.current = true
      el.scrollTop = el.scrollHeight
    }
  }, [status])

  /**
   * 引用条点回原消息：seq 优先、messageId 兜底；滚到居中并闪一下（.rowFlash）。
   * 直接用 DOM（不落 React state）：跳转是瞬时视觉反馈，不该牵动整个列表重渲染。
   */
  const flashClass: string | undefined = styles.rowFlash
  useEffect(() => {
    if (jump === null || jump === undefined) return
    const el = scrollRef.current
    if (el === null) return
    const selector = jump.seq !== null
      ? `[data-mid="m:${jump.seq}"]`
      : jump.messageId !== null && jump.messageId !== ''
        ? `[data-msgid="${jump.messageId}"]`
        : null
    if (selector === null) return
    const target = el.querySelector(selector)
    if (!(target instanceof HTMLElement)) return
    // 用户在往回看：别让「贴底」把它拽回最新
    nearBottomRef.current = false
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
    if (flashClass !== undefined) {
      target.classList.add(flashClass)
      window.setTimeout(() => target.classList.remove(flashClass), 1200)
    }
  }, [jump, flashClass])

  const showError = status === 'error'
  const showRetry = !showError && retryableText != null && retryableText !== ''
  // 历史加载中：替代消息列表渲染骨架屏（两轮「提问 + 回复」占位轮廓 + 呼吸动画，
  // 与主程序「新建对话」ChatHistory 的 HistorySkeleton 同款观感；模块自包含，不复用壳内组件）。
  const showSkel = status === 'loading' && messages.length === 0

  return (
    <div className={styles.wrap}>
      <div className={styles.scroll} ref={scrollRef} onScroll={handleScroll}>
        {showSkel && <HistorySkeletonBlock />}
        {hasMore && (
          <button type="button" className={styles.loadMore} disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? '加载中…' : '加载更早'}
          </button>
        )}
        {messages.length === 0 && status === 'ready' && (
          <div className={styles.empty}>暂无消息</div>
        )}
        {visible.map((m, i) => (
          <MessageRow
            key={m.id}
            msg={m}
            showHead={m.role !== 'ai' || i === 0 || visible[i - 1]!.role !== 'ai'}
            executorName={executorName}
            executorAvatar={avatarNode}
            onMention={onMention}
            onQuote={onQuote}
            showThinking={m.role === 'ai' && working && i === lastAiIndex}
          />
        ))}
        {/* working 但尚未出现任何 AI 消息（刚提交、首帧未到）：独立 pending 行补位，避免「思考执行中…」空窗。 */}
        {working && lastAiIndex === -1 && (
          <div className={styles.pendingRow}>
            <span className={styles.aiAvatar}>{avatarNode}</span>
            <div className={styles.aiMain}>
              <div className={styles.aiHead}>
                <span className={styles.aiName}>{executorName}</span>
              </div>
              <div className={styles.thinking}>
                <span className={styles.thinkingDot} />
                思考执行中…
              </div>
            </div>
          </div>
        )}
        {showError && (
          <div className={styles.errBar}>
            <span className={styles.errText}>{error ?? '加载失败'}</span>
            {onRetryOpen && (
              <button type="button" className={styles.errBtn} onClick={onRetryOpen}>重试</button>
            )}
          </div>
        )}
        {showRetry && (
          <div className={styles.retryBar}>
            <span className={styles.errText}>上次发送未收到回复，可重试</span>
            <button type="button" className={styles.errBtn} onClick={() => void onRetryLastMessage?.()}>重试发送</button>
          </div>
        )}
      </div>
      {/* 回到底部：滚离底部时出现（浮动圆钮，与壳 ChatHistory .downBtn 同款观感） */}
      {showDown && messages.length > 0 && (
        <button type="button" className={styles.downBtn} title="回到底部" onClick={toBottom}>
          {ICONS['down']}
        </button>
      )}
    </div>
  )
}

/**
 * 历史加载骨架块（纯展示、无状态）—— 2026-10-30 补「打开会话无加载等待」的缺口。
 * 与主程序「新建对话」ChatHistory 的 HistorySkeleton 同款观感（右侧提问气泡轮廓 +
 * 左侧名字条 + 三行渐短文本，呼吸动画），但按模块自包含铁律在本模块内实现、
 * 样式落 chat-messages.module.scss（.histSkel 一族）。
 */
function HistorySkeletonBlock() {
  return (
    <div className={styles.histSkel} aria-hidden="true">
      {[0, 1].map((i) => (
        <div key={i} className={styles.histSkelTurn}>
          <div className={styles.histSkelUser} />
          <div className={styles.histSkelAi}>
            <span className={styles.histSkelName} />
            <span className={`${styles.histSkelLine} ${styles.histSkelW88}`} />
            <span className={`${styles.histSkelLine} ${styles.histSkelW60}`} />
            <span className={`${styles.histSkelLine} ${styles.histSkelW38}`} />
          </div>
        </div>
      ))}
    </div>
  )
}

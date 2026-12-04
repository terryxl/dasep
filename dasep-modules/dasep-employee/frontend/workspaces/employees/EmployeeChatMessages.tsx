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
 *    鼠标移到名字那行才内联显示 —— 四颗：**复制 / 引用回复 / 复制元数据 / 删除**
 *    （2026-11-01 加删除、2026-11-08 加复制元数据；四颗都带 data-tip 气泡，样式见 scss）。
 *  - 头像缺失时渲染默认头像，保证每条左侧消息版面一致。
 *  - 「思考执行中…」仅在员工正在回复（working）时显示在正文上方，回复结束即隐藏。
 *  - 用户（右侧）消息：右侧气泡 + 时间 + **悬浮显隐的 复制/删除 按钮行**（2026-11-01，
 *    与左侧 AI 消息同一套交互口径）。该条若带引用，气泡内先渲染引用卡再跟正文。
 *
 * 多选删除（2026-11-01，交互完全对齐主程序对话窗口）：
 *  - 入口：hover 消息上的「删除」按钮（AI 行在按钮行内；用户行在悬浮操作行内）——
 *    点删除**不是直接删**，而是进入多选模式并自动选中该消息所在的**整轮**
 *    （用户消息 + 它触发的全部 AI 条目，含被渲染层过滤掉的「空壳工具回合」——
 *    这些节点的 messageId 也在模型上下文里，必须一起替换掉）。
 *  - 多选模式：每条消息前出现 checkbox（点气泡/行也可切换），底部浮出操作条
 *    （已选 N 条 / 取消 / 删除），点删除弹确认（不可恢复提示）后才真正执行。
 *  - 执行：把选中条目的 messageId（未落库的跳过）交给 `onDelete` 回调 ——
 *    单聊由 ChatPanel 走 host `dasep-message/removeMany`（DSH surface replace：
 *    从模型上下文与视图一并移除该轮的用户消息、模型回答与工具调用）；mock 历史无删除能力。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CompactionDivider, ICONS, MarkdownText, McpUiRenderer, useAutoScrollbar, type CompactionSummary, type MockUiDefinition } from '@dasep-ai/component'
import { splitQuotes, type QuoteInfo, type QuoteRef, type MessageModelRequest } from '@dasep-ai/common'
import { COPY_METADATA_TIP, writeClipboard } from './lib/messageMetadata'
import { phaseLabelOf, type TurnPhase } from './turnPhase'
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
  /**
   * 这条 AI 正文是**执行中的中间回复**（2026-11-25）：本地后台任务（如建团队草案）还在跑，
   * 库里的 reply_text 只是占位文案。渲染时走动态扫光行（与主程序「思考执行」同一套），
   * 任务一结束（done/failed）该标记消失，自动回落成普通正文。
   */
  liveText?: boolean
}

/** 引用条跳转请求（由 ChatPanel 的引用条点击发起，token 变化即触发一次定位）。 */
export interface QuoteJumpRequest {
  seq: number | null
  messageId: string | null
  token: number
}

interface EmployeeChatMessagesProps {
  messages: ReadonlyArray<ChatMsg>
  /** 压缩 checkpoint 分隔线（来自 useChatProjection 的 compactions），按 seq 与消息交错渲染。 */
  compactions?: CompactionSummary[]
  sessionId: string | null
  /** 是否有正在进行的流式轮次（提交后 → true）。 */
  working: boolean
  /**
   * 回合进行中（2026-11-02）：**含外部触发的轮次**（QQ / 任务派发投喂进来的提问）。
   * `working` 只跟踪本界面自己 submit 的发送；QQ 那边 @ 了员工时本界面没有 submit，
   * 只随 follow 流收到 turn/start / turn/end —— 由父级扫事件流算出真值传进来。
   * 用途：① 最后一条 AI 消息还没内容时显示「回复中…」；② 回合结束仍无内容 → 显示
   * max-tokens 空回复说明（而不是一直空着）。
   */
  turnRunning?: boolean
  /**
   * 执行阶段（2026-11-14 关键节点状态）：父级从投影运行轮末端活动判定
   * （上下文准备中 / 思考中 / 工具执行中 / 上下文压缩中 / 结果整理中，见 turnPhase.ts）。
   * 替代原来一成不变的「回复中… / 思考执行中…」；缺省回退通用「思考执行中…」。
   */
  phase?: TurnPhase | null
  /** 是否有更早消息可加载。 */
  hasMore: boolean
  loadingMore?: boolean
  /** 会话打开状态。 */
  status?: 'idle' | 'loading' | 'ready' | 'error'
  /** 打开/流错误文案。 */
  error?: string | null
  /** 最近一次提交未产出回复的用户文本（超时后可重试）。 */
  retryableText?: string | null
  /** 最近一轮是否被用户停止（turn/end reason.kind==='aborted'）；用于显示「回复中断」标记。 */
  stopped?: boolean
  /** 最近一轮是否被 host 硬停（连续调用未启用工具达上限）；用于显示「已停止 · 能力受限」标记。 */
  hardStopped?: boolean
  /** 限流/请求失败自动重试仍失败（useChatSession 实时状态）；用于显示「回复失败」条。 */
  retryFailure?: { seq: number; attempt: number; max: number; code: string; message?: string } | null
  /** 加载更早消息。 */
  onLoadMore: () => void
  /** 打开历史失败后重新 follow。 */
  onRetryOpen?: () => void
  /** 重试最近一次提交。 */
  onRetryLastMessage?: () => void
  /** 执行者（数字员工）**展示名**：`昵称（名字）`，见 shared.employeeDisplayName。 */
  executorName: string
  /**
   * 执行者**提及名**（点名字/头像 → `@xxx` 插进输入框用）。
   * 与 executorName 分开：展示名带括号、下游按名字匹配会对不上；缺省回落到 executorName。
   */
  executorMentionName?: string
  /** 执行者头像（已带 chatAvatar 样式的 ReactNode）；缺省时用默认头像兜底。 */
  executorAvatar?: ReactNode
  /** 点击头像/名字 →「@ 员工」追加到输入框。 */
  onMention?: (name: string) => void
  /** 引用回复 → 交给 ChatPanel 挂到输入盒上沿的引用条。 */
  onQuote?: (q: QuoteRef) => void
  /** 任务引用卡点击 → 直达任务详情页。 */
  onOpenTask?: (taskId: string, taskTitle: string) => void
  /** 从引用条点回原消息：按 seq（优先）/ messageId 定位并闪一下。 */
  jump?: QuoteJumpRequest | null
  /**
   * 批量删除（2026-11-01）：入参 = 选中条目的 DSH messageId 列表（未落库的已过滤）。
   * 不传 = 无删除能力（mock 历史），删除入口整体隐藏。失败请 throw（本组件统一 alert）。
   */
  onDelete?: (messageIds: string[]) => Promise<void> | void
  /**
   * 多选态上抛（2026-11-02）：进入/退出多选时通知父级。
   * 用途：多选时父级要**收起底部输入框**（主程序对话窗口就是这行为 —— 输入区让位给
   * 「已选 N 条 / 取消 / 删除」操作条），否则弹层/操作条会被输入框挤掉。
   */
  onSelectionChange?: (active: boolean) => void
  /**
   * seq → 本次模型请求摘要（2026-11-08「复制元数据」）：ChatPanel 从 `chat.events` 的
   * `assistant/message` 定稿帧建索引，取的是**实际调用**的 provider/model/usage/耗时。
   * 不传 / 该消息查不到（流式未定稿、用户消息）= 元数据里 modelRequest 为 null。
   */
  modelRequestBySeq?: ReadonlyMap<number, MessageModelRequest>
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
 * 收集一条消息所在「整轮」的条目 id（多选模式的自动预选）。
 *
 * 一轮 = 一条用户消息 + 其后全部 AI 条目（直到下一条用户消息）。AI 消息点击时向前回溯
 * 到最近的用户消息再整轮收 —— 与主程序「删除自动带上配对的另一条」同口径，但这里收的是
 * **整轮**：一轮里的空壳 AI 条目（纯工具回合，渲染层被过滤）节点的 messageId 也在模型
 * 上下文里，只删定稿那条会留下孤儿上下文。
 */
function collectTurnEntryIds(messages: ReadonlyArray<ChatMsg>, clickedId: string): string[] {
  const idx = messages.findIndex((m) => m.id === clickedId)
  if (idx < 0) return [clickedId]
  let start = idx
  if (messages[idx]!.role === 'ai') {
    for (let i = idx; i >= 0; i--) {
      if (messages[i]!.role === 'user') {
        start = i
        break
      }
    }
  }
  const ids: string[] = []
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!
    if (i > start && m.role === 'user') break
    ids.push(m.id)
  }
  return ids
}

/** 多选 checkbox（纯外观；对齐主程序 MessageSelectCheckbox —— 16px 方框 + 内联 SVG 勾）。 */
function SelBox({ on }: { on: boolean }) {
  return (
    <span className={on ? `${styles.selBox} ${styles.selBoxOn}` : styles.selBox} aria-hidden="true">
      {on ? (
        <svg viewBox="0 0 12 12" width="10" height="10">
          <path
            d="M2.5 6.5 5 9l4.5-5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
    </span>
  )
}

/**
 * 单条消息组件（memo 隔离，流式时不整窗重渲染）。
 * 交互回调按 messageId 稳定化交给 memo，避免每条消息因父级回调变化而重渲染。
 */
const MessageRow = memo(function MessageRow({
  msg,
  sessionId,
  showHead,
  executorName,
  executorMentionName,
  executorAvatar,
  onMention,
  onQuote,
  onJumpQuote,
  onOpenTask,
  showThinking,
  phase,
  showEmptyReplyHint,
  selectionActive,
  selected,
  canDelete,
  onToggle,
  onEnterSelect,
  modelRequestBySeq,
}: {
  msg: ChatMsg
  /** 当前 DSH 会话 id（「复制元数据」用；只带标识，不带正文）。 */
  sessionId: string | null
  /** 连续 AI 消息是否为组首（组首才显示「头像+名字」头行，组内后续只留 hover 操作行）。 */
  showHead: boolean
  executorName: string
  /** 提及名（点名字/头像时插进输入框的那个 `@xxx`；与展示名分开）。 */
  executorMentionName: string
  executorAvatar: ReactNode
  onMention?: (name: string) => void
  onQuote?: (q: QuoteRef) => void
  /** 点气泡里的引用卡 → 跳回被引用的原消息（seq 优先、messageId 兜底）。 */
  onJumpQuote?: (t: { seq: number | null; messageId: string | null }) => void
  /** 任务引用卡点击 → 直达任务详情页。 */
  onOpenTask?: (taskId: string, taskTitle: string) => void
  showThinking: boolean
  /** 执行阶段（2026-11-14 关键节点状态，见组件 props 注释与 turnPhase.ts）；缺省回退「思考执行中…」。 */
  phase?: TurnPhase | null
  /** 最后一条 AI 消息且回合已结束仍无正文 → 气泡里按回复样式给 max-tokens 空回复说明（不再空白）。 */
  showEmptyReplyHint: boolean
  /** 多选模式进行中：隐藏 hover 按钮、显示 checkbox、点行=切换选中。 */
  selectionActive: boolean
  /** 本条是否被选中（多选模式高亮）。 */
  selected: boolean
  /** 是否有删除能力（无 = 不渲染删除按钮）。 */
  canDelete: boolean
  /** 多选模式切换本条选中态（父级 useCallback 稳定化）。 */
  onToggle: (id: string) => void
  /** 点「删除」进入多选模式并预选整轮（父级 useCallback 稳定化）。 */
  onEnterSelect: (id: string) => void
  /** seq → 本次模型请求摘要（「复制元数据」用；不传 = 该条无模型信息）。 */
  modelRequestBySeq?: ReadonlyMap<number, MessageModelRequest>
}) {
  const [copied, setCopied] = useState(false)
  /** 「复制元数据」的结果回显（tip 切成「已复制 / 复制失败」，1.4s 后复位）。 */
  const [metaCopied, setMetaCopied] = useState<'ok' | 'fail' | null>(null)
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

  /**
   * 「复制元数据」（2026-11-08）：把本条回复在 DSH 会话 / 视图里的定位信息打成 JSON。
   * 只带标识与统计量，**不带正文全文**（正文另有「复制」按钮）——与壳 ChatHistory 同口径。
   */
  const copyMeta = () => {
    const atMs = msg.at.getTime()
    const hasTime = Number.isFinite(atMs)
    const payload = {
      scope: 'employee-chat',
      sessionId,
      executorName,
      messageId: msg.messageId,
      viewId: msg.id,
      seq: msg.seq,
      role: msg.role,
      at: hasTime ? new Date(atMs).toISOString() : null,
      atEpochMs: hasTime ? atMs : null,
      textChars: msg.text.length,
      quoteCount: parsed.quotes.length,
      attachments: (msg.attachments ?? []).map((a) => ({ kind: a.kind, name: a.name })),
      mockUi: msg.mockUi != null,
      // 本次模型请求的运行时事实（provider/model/usage/耗时）；流式未定稿 / 用户消息 = null。
      modelRequest: msg.seq !== null ? (modelRequestBySeq?.get(msg.seq) ?? null) : null,
    }
    void writeClipboard(JSON.stringify(payload, null, 2)).then((ok) => {
      setMetaCopied(ok ? 'ok' : 'fail')
      window.setTimeout(() => setMetaCopied(null), 1400)
    })
  }
  /** 元数据按钮的 tip：写完剪贴板短暂回显结果，之后回到说明文案。 */
  const metaTip = metaCopied === 'ok' ? '已复制元数据' : metaCopied === 'fail' ? '复制失败' : COPY_METADATA_TIP

  /**
   * 这条消息是否值得引用（2026-11-12）：**有正文**的消息才给「引用回复」按钮。
   * 员工回复的空终态（模型把预算花在思考上、正文零字 → 显示「这轮没有生成正文…」说明）
   * 没有可引用的内容，引用它只会在输入盒上沿生成一条空引用条。判据取去空白后的原文，
   * 不取 parse 后的 body（只有引用块没有正文的极端情况仍算有内容）。
   * 2026-12-01：真人自己的消息也复用这个判据（右侧气泡的「引用回复」）。
   */
  const quotable = msg.text.trim() !== ''

  /**
   * 员工回复的 hover 按钮行（组首头行 / 组内后续共用一份，避免两处文案漂移）：
   * 复制 / 引用回复 / **复制元数据** / 删除 —— 四颗都带 data-tip（气泡样式见 chat-messages.module.scss）。
   * 多选模式下整体不渲染（checkbox 接管交互）。
   */
  const aiActions = !selectionActive ? (
    <div className={styles.aiActions}>
      <button type="button" className={styles.aiAct} data-tip={copied ? '已复制' : '复制正文'} aria-label="复制" onClick={copy}>
        {ICONS['copy']}
      </button>
      {/* 引用回复（2026-11-12）：**没有正文**的消息不渲染这颗按钮。
          典型就是「这轮没有生成正文（模型提前结束了这一轮）…」那条空终态（msg.text 为空，
          正文位置被空回复说明占着）—— 引用它只会得到一条空引用条（用户截图：输入盒上沿
          一条什么都没有的框 + ✕），既无意义也误导。有正文（含仅含附件以外的文本）才给按钮。 */}
      {quotable && (
        <button
          type="button"
          className={styles.aiAct}
          data-tip="引用回复"
          aria-label="引用回复"
          onClick={() => onQuote?.({ messageId: msg.messageId ?? '', seq: msg.seq ?? null, role: 'ai', text: msg.text })}
        >
          {ICONS['reply']}
        </button>
      )}
      <button type="button" className={styles.aiAct} data-tip={metaTip} aria-label="复制元数据" onClick={copyMeta}>
        {ICONS['info']}
      </button>
      {canDelete && (
        <button
          type="button"
          className={styles.aiAct}
          data-tip="删除消息（多选）"
          aria-label="删除"
          onClick={() => onEnterSelect(msg.id)}
        >
          {ICONS['trash']}
        </button>
      )}
    </div>
  ) : null

  /**
   * 引用卡（2026-12-01）：**发送出去之后**的呈现对齐主程序「新建任务」对话的 `.quoteCard` ——
   * 抬头（回复图标 + 「引用 · 说话人」）+ 最多 3 行摘录，整卡可点回被引用的原消息。
   * 原来这里是气泡内的小摘录块（`.quoteChip`），既不好认也点不动。
   *
   * 定位靠 `seq`（`data-mid="m:<seq>"`）优先、`messageId` 兜底；两者都没有（外部/老消息）
   * 就退化成静态卡 —— 不给手型光标，不假装能跳。
   */
  const quoteCardOf = (q: QuoteInfo, key: string) => {
    const label = q.sourceLabel ?? (q.role === 'ai' ? executorName : '我')
    // 任务引用（# 历史任务）：data 里带 taskId；点击直达任务详情页，而不是跳消息。
    const refData = q.data as { kind?: string; taskId?: string; title?: string } | null
    const taskRef = refData !== null && refData.kind === 'task-ref' && typeof refData.taskId === 'string'
      ? refData
      : null
    // 多选模式下行点击 = 切换选中，别让卡片跳转和它抢同一个点击；父级没给跳转能力就不装成可点
    const canJump = !selectionActive && onJumpQuote !== undefined &&
      (q.seq !== null || (q.messageId !== null && q.messageId !== ''))
    const inner = (
      <>
        <span className={styles.quoteCardHead}>
          {ICONS['reply']}
          引用 · {label}
        </span>
        <span className={styles.quoteCardBody}>{q.excerpt}</span>
        {q.truncated && <span className={styles.quoteCardMore}>原消息较长，此处仅保留首尾摘要</span>}
      </>
    )
    if (taskRef !== null && onOpenTask !== undefined) {
      return (
        <button
          key={key}
          type="button"
          className={styles.quoteCard}
          data-tip="查看任务详情"
          aria-label="查看任务详情"
          onClick={() => onOpenTask(taskRef.taskId!, taskRef.title ?? '')}
        >
          {inner}
        </button>
      )
    }
    if (!canJump) {
      return (
        <div key={key} className={`${styles.quoteCard} ${styles.quoteCardStatic}`}>
          {inner}
        </div>
      )
    }
    return (
      <button
        key={key}
        type="button"
        className={styles.quoteCard}
        data-tip="跳转到被引用的消息"
        aria-label="跳转到被引用的消息"
        onClick={() => onJumpQuote?.({ seq: q.seq, messageId: q.messageId })}
      >
        {inner}
      </button>
    )
  }

  /** 多选模式下点行 = 切换选中（普通模式点行无行为）。 */
  const rowClick = selectionActive ? () => onToggle(msg.id) : undefined

  const rowClass = isUser ? styles.userRow : styles.aiRow

  if (isUser) {
    return (
      <div className={rowClass} {...anchor} onClick={rowClick} style={rowClick ? { cursor: 'pointer' } : undefined}>
        {/* 引用卡搬到气泡**外面**、气泡上方（与主程序同构）：品牌色气泡里放浅色卡会糊成一片，
            而且主程序就是这样排的 —— 引用是「这条消息在回什么」，不是消息正文的一部分。 */}
        {parsed.quotes.length > 0 && (
          <div className={styles.userQuotes}>
            {parsed.quotes.map((q, i) => quoteCardOf(q, `${q.seq ?? q.messageId ?? 'q'}-${i}`))}
          </div>
        )}
        {(parsed.body !== '' || parsed.quotes.length === 0) && (
          <div className={styles.userBubble}>
            {/* linkFiles 用默认 true：正文里的本地路径要能点开（走右侧分屏，见 SplitLayout）。
                原先关掉它是「模块页没有分屏」时代的折中，现在面板里已有分屏，应恢复可点。 */}
            {parsed.body !== '' ? <MarkdownText text={parsed.body} /> : null}
          </div>
        )}
        {/* 元信息行：时间在左 + 悬浮显隐的 复制/引用/删除 在右（2026-11-01，与左侧 AI 消息同一套交互）。
            2026-12-01：真人自己的消息也支持「引用回复」（原来只有员工回复有）；role 传 'user'，
            引用条抬头按展示层回落成「我」。多选模式下按钮隐藏、checkbox 落在气泡下方右侧。 */}
        <div className={styles.userMetaRow}>
          <span className={styles.userMeta}>{timeLabel(msg.at)}</span>
          {!selectionActive && (
            <div className={styles.userActions}>
              <button type="button" className={styles.aiAct} data-tip={copied ? '已复制' : '复制'} aria-label="复制" onClick={copy}>
                {ICONS['copy']}
              </button>
              {/* 与 AI 消息同判据：没有正文的消息不给按钮（避免空引用条）。 */}
              {quotable && (
                <button
                  type="button"
                  className={styles.aiAct}
                  data-tip="引用回复"
                  aria-label="引用回复"
                  onClick={() => onQuote?.({ messageId: msg.messageId ?? '', seq: msg.seq ?? null, role: 'user', text: msg.text })}
                >
                  {ICONS['reply']}
                </button>
              )}
              {canDelete && (
                <button
                  type="button"
                  className={styles.aiAct}
                  data-tip="删除"
                  aria-label="删除"
                  onClick={() => onEnterSelect(msg.id)}
                >
                  {ICONS['trash']}
                </button>
              )}
            </div>
          )}
        </div>
        {selectionActive && (
          <div className={styles.meCheck}>
            <SelBox on={selected} />
          </div>
        )}
      </div>
    )
  }

  /** 多选模式下名字/头像点击改为切换选中（普通模式保持 @ 员工）。 */
  const mentionOrToggle = () => (selectionActive ? onToggle(msg.id) : onMention?.(executorMentionName))

  return (
    <div className={rowClass} {...anchor} onClick={rowClick} style={rowClick ? { cursor: 'pointer' } : undefined}>
      {selectionActive && <SelBox on={selected} />}
      {/* 左侧头像（点击 = @ 员工；多选模式下点击 = 切换选中） */}
      <span
        className={styles.aiAvatar}
        role="button"
        tabIndex={0}
        title={selectionActive ? undefined : '点击 @TA'}
        onClick={mentionOrToggle}
        onKeyDown={(e) => e.key === 'Enter' && mentionOrToggle()}
      >
        {executorAvatar}
      </span>
      <div className={styles.aiMain}>
        {/* 名字头行（组首）：名字 → 时间 → （悬浮时）按钮行；点击名字/头像即 @ 到输入框。
            组内后续条目不重复名字头行（对齐「新建任务」聊天页的轮次分组口径：一轮只报一次名），
            只留一条 hover 本条才浮现的操作行（时间 + 复制/引用/元数据/删除），平时隐占位不显。
            多选模式下按钮行整体隐藏（checkbox 接管交互）。 */}
        {showHead ? (
          <div className={styles.aiHead}>
            <span
              className={styles.aiName}
              title={selectionActive ? undefined : '点击 @TA'}
              onClick={mentionOrToggle}
            >
              {executorName}
            </span>
            <span className={styles.aiTime}>{timeLabel(msg.at)}</span>
            {aiActions}
          </div>
        ) : (
          <div className={styles.aiHeadSub}>
            <span className={styles.aiTime}>{timeLabel(msg.at)}</span>
            {aiActions}
          </div>
        )}
        {/* 思考执行瞬态：仅在流式/working 时显示，结束即隐藏；文案 = 当前执行阶段（关键节点状态） */}
        {showThinking && (
          <div className={styles.thinking}>
            <span className={styles.thinkingDot} />
            <span className={styles.thinkingText}>{phaseLabelOf(phase)}</span>
          </div>
        )}
        {/* 正文气泡 */}
        <div className={styles.aiBubble}>
          {msg.text ? (
            msg.liveText ? (
              /* 执行中的中间回复（2026-11-25）：不渲染成正文，走与「思考执行」同款的动态扫光行
                 —— 仍在跑，读者一眼看出这不是定稿。 */
              <div className={styles.thinking}>
                <span className={styles.thinkingDot} />
                <span className={styles.thinkingText}>{msg.text}</span>
              </div>
            ) : (
              // linkFiles 默认 true：本地路径可点 → 右侧分屏打开（见 ChatPanel 的 SplitLayout）
              <MarkdownText text={msg.text} />
            )
          ) : showEmptyReplyHint ? (
            /* 空回复说明（2026-11-02）：推理模型把输出预算花在思考上、正文零字时，
               此前气泡一直空着像「卡死」。按正常回复样式给出原因 + 出路（重发 / 换模型）。
               ⚠️ 2026-11-02 修正：原先只在「最后一条 AI 消息」上显示，一旦又发一条消息，
               上一条的说明就消失、只留一个空气泡（用户口径「再发一条那一条就不显示了」）。 */
            <div className={styles.emptyReplyHint}>
              这轮没有生成正文（模型提前结束了这一轮）。可以重新发送一次，或到员工设置里换个模型。
            </div>
          ) : null}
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
    prev.sessionId === next.sessionId &&
    prev.showHead === next.showHead &&
    prev.executorName === next.executorName &&
    prev.executorMentionName === next.executorMentionName &&
    prev.executorAvatar === next.executorAvatar &&
    prev.showThinking === next.showThinking &&
    prev.phase === next.phase &&
    prev.showEmptyReplyHint === next.showEmptyReplyHint &&
    prev.onMention === next.onMention &&
    prev.onQuote === next.onQuote &&
    prev.onJumpQuote === next.onJumpQuote &&
    prev.selectionActive === next.selectionActive &&
    prev.selected === next.selected &&
    prev.canDelete === next.canDelete &&
    prev.onToggle === next.onToggle &&
    prev.onEnterSelect === next.onEnterSelect &&
    prev.modelRequestBySeq === next.modelRequestBySeq
  )
})

export default function EmployeeChatMessages(props: EmployeeChatMessagesProps) {
  const {
    messages,
    compactions = [],
    sessionId,
    working,
    stopped = false,
    hardStopped = false,
    retryFailure = null,
    turnRunning = false,
    phase = null,
    hasMore,
    loadingMore,
    status,
    error,
    retryableText,
    onLoadMore,
    onRetryOpen,
    onRetryLastMessage,
    executorName,
    executorMentionName,
    executorAvatar,
    onMention,
    onQuote,
    onOpenTask,
    jump,
    onDelete,
  } = props

  /** 提及名缺省 = 展示名（老调用点只传 executorName 也能跑，不会插出 undefined）。 */
  const mentionName = executorMentionName ?? executorName

  const scrollRef = useRef<HTMLDivElement | null>(null)
  /** 右侧窄滚动条：滚动时显形，停手淡出（与主程序 ChatHistory 同款）。 */
  const sbRef = useAutoScrollbar<HTMLDivElement>()
  const attachScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    sbRef(el)
  }, [sbRef])
  const nearBottomRef = useRef(true)
  /** 「回到底部」浮动钮显隐（滚离底部 > 24px 出现，与壳 ChatHistory 同口径）。 */
  const [showDown, setShowDown] = useState(false)
  // 上滑到顶自动加载更早：滚动互斥锁 + 预取后锚定（非虚拟列表，需手动按高度差补回 scrollTop）。
  const loadMoreGuardRef = useRef(false)
  const loadAnchorRef = useRef<{ height: number; top: number } | null>(null)
  // 「用户真的上滑过」门禁（2026-11-14）：程序写 scrollTop（开屏滚底 / prepend 锚定 / RO 补底）
  // 同样派发 scroll 事件，只判 scrollTop<80 会在进页面时连锁翻页。armed 只由用户的
  // wheel / touchmove / pointerdown 置位，触发一次即消耗，需再次上滑才翻下一页。
  const userScrollArmedRef = useRef(false)
  const lastScrollTopRef = useRef(0)
  useEffect(() => {
    if (loadingMore) {
      // 开始加载：记下当前高度与滚动位置，prepend 后据此把视口补回原消息。
      const el = scrollRef.current
      loadAnchorRef.current = el ? { height: el.scrollHeight, top: el.scrollTop } : null
      return
    }
    // 加载结束：按高度差补偿（按钮与滚顶触发共用；滚顶时 top≈0 即停在首条新消息上）。
    const anchor = loadAnchorRef.current
    loadAnchorRef.current = null
    loadMoreGuardRef.current = false
    if (anchor === null) return
    requestAnimationFrame(() => {
      const cur = scrollRef.current
      if (cur !== null) cur.scrollTop = anchor.top + (cur.scrollHeight - anchor.height)
    })
  }, [loadingMore])

  /**
   * 多选删除状态（2026-11-01，交互对齐主程序对话窗口）：
   * selMode = 多选进行中；selIds = 选中条目的 id 集合（条目 id，删除时才映射成 messageId）。
   */
  const [selMode, setSelMode] = useState(false)
  const [selIds, setSelIds] = useState<ReadonlySet<string>>(() => new Set())
  const [deleting, setDeleting] = useState(false)
  /** 确认弹窗开关（对齐主程序：点删除先弹确认，确认后才真正删）。 */
  const [confirmOpen, setConfirmOpen] = useState(false)

  /** 多选态上抛：父级据此收起输入框（进/退多选各一次，selMode 之外没有别的状态变化）。 */
  const notifySelection = props.onSelectionChange
  useEffect(() => {
    notifySelection?.(selMode)
  }, [notifySelection, selMode])
  // 卸载时必须复位：否则「多选中切走员工」会让新员工页一进来就没输入框。
  useEffect(() => () => notifySelection?.(false), [notifySelection])

  /** 消息快照 ref：进入多选/执行删除时取最新列表，不把 messages 拉进回调依赖（回调才能稳定）。 */
  const messagesRef = useRef(messages)
  messagesRef.current = messages

  /** 进入多选：预选该消息所在整轮（点删除 ≠ 直接删，先选择再确认 —— 与主程序同口径）。 */
  const enterSelect = useCallback((id: string) => {
    setSelMode(true)
    setSelIds(new Set(collectTurnEntryIds(messagesRef.current, id)))
  }, [])

  /** 多选模式下切换单条选中。 */
  const toggleSel = useCallback((id: string) => {
    setSelIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /** 全选 / 取消全选：覆盖当前时间线里的全部条目。 */
  const selectableIds = useCallback((): string[] => messagesRef.current.map((m) => m.id), [])
  const allSelected = selectableIds().length > 0 && selectableIds().every((id) => selIds.has(id))
  const toggleAll = useCallback(() => {
    const ids = selectableIds()
    setSelIds((prev) => {
      const all = ids.length > 0 && ids.every((id) => prev.has(id))
      return all ? new Set<string>() : new Set(ids)
    })
  }, [selectableIds])

  /** 退出多选（清空选中）。 */
  const exitSelect = useCallback(() => {
    setSelMode(false)
    setSelIds(new Set())
    setConfirmOpen(false)
  }, [])

  /** 条目 id → 已落库 messageId（未落库的跳过）。 */
  const collectMessageIds = (): string[] => {
    const byEntry = new Map(messagesRef.current.map((m) => [m.id, m.messageId]))
    const ids: string[] = []
    for (const id of selIds) {
      const mid = byEntry.get(id)
      if (mid !== null && mid !== undefined && mid !== '' && !ids.includes(mid)) ids.push(mid)
    }
    return ids
  }

  /** 点「删除」：先收集可删 id，无则提示；有则打开确认弹窗（对齐主程序 ConfirmDialog）。 */
  const requestDelete = (): void => {
    if (onDelete === undefined || deleting) return
    if (collectMessageIds().length === 0) {
      window.alert('选中的消息尚未落库，无法删除。')
      return
    }
    setConfirmOpen(true)
  }

  /** 确认后执行删除：交给 onDelete，成功才退出多选。 */
  const doDelete = async (): Promise<void> => {
    if (onDelete === undefined || deleting) return
    const ids = collectMessageIds()
    if (ids.length === 0) {
      setConfirmOpen(false)
      return
    }
    setDeleting(true)
    try {
      await onDelete(ids)
      setConfirmOpen(false)
      exitSelect()
    } catch (err) {
      window.alert(`删除失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDeleting(false)
    }
  }

  /** 头像节点一次性解析（缺省 → 默认头像）：身份稳定，memo 行才不会被无谓重渲染。 */
  const avatarNode = useMemo(() => resolveAvatar(executorAvatar), [executorAvatar])

  /**
   * 可见消息：过滤「空 AI 定稿条目」（无正文/无附件/无 mockUi —— DSH 一轮里的纯工具回合中间壳）。
   * 这类条目一轮可能产出多条，照渲染就是「头像+名字」空行连刷（2026-10-31 用户截图），
   * 与「新建任务」聊天页按轮次分组的口径不符。
   *
   * ⚠️ 2026-11-12 修正（用户口径：「回复你好之后，原来那句『这轮没有生成正文（模型提前结束了
   * 这一轮）…』就不显示了」）：原判据是「不是列表**最后一条** AI 就丢掉」。问候类零模型回执
   * （本地气泡，seq=null）插进消息流后，上一轮那条真正该保留的**空终态**不再是最后一条 AI，
   * 于是被当成中间壳整条吞掉 —— 连空正文说明一起消失（本意只是去掉轮内的空壳）。
   * 判据改为按**轮次**看：
   *   - 后面先遇到 AI（同一回合的后续壳）→ 中间壳，丢掉；
   *   - 后面先遇到 user / 到结尾 → 这一轮终态，保留（气泡里按回复样式给空正文说明）。
   */
  const visible = useMemo(() => {
    return messages.filter((m, i) => {
      if (m.role !== 'ai') return true
      if (m.text !== '' || (m.attachments?.length ?? 0) > 0 || !!m.mockUi) return true
      for (let j = i + 1; j < messages.length; j++) {
        const n = messages[j]!
        if (n.role === 'ai') return false
        if (n.role === 'user') return true
      }
      return true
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

  /** 只有用户主动滚动才「武装」：程序写 scrollTop 不经过这里。 */
  const armUserScroll = () => { userScrollArmedRef.current = true }
  /** 滚动：更新贴底标记 + 「回到底部」显隐（照抄壳 ChatHistory：dist > 24 出现）。 */
  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const prev = lastScrollTopRef.current
    lastScrollTopRef.current = el.scrollTop
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    nearBottomRef.current = dist < 60
    setShowDown(dist > 24)
    // 上滑到顶：分页读取更早历史。**必须用户主动上滑过**（armed）且这一帧 scrollTop
    // 确实在变小；程序写 scrollTop 不会置 armed，故进页面 / prepend 锚定 / RO 补底
    // 都不会连锁翻页。触发后消耗 armed，需再次上滑才翻下一页。
    if (el.scrollTop < 80 && el.scrollTop < prev && userScrollArmedRef.current
      && hasMore && !loadingMore && !loadMoreGuardRef.current) {
      userScrollArmedRef.current = false
      loadMoreGuardRef.current = true
      onLoadMore()
    }
  }

  /**
   * 容器自身高度变化补底（2026-11-13）：输入框随内容长到 12 行会把消息区压矮 200+px，
   * 浏览器不会为此发 scroll 事件，上面的 handleScroll 与「消息变化才滚底」的 effect
   * 都不会触发 → scrollTop 停在旧位置，看着像「滚不到最下面」。
   * 盯容器尺寸：贴底态补底，并顺手刷新按钮与 nearBottom。
   */
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (nearBottomRef.current && el.scrollTop + el.clientHeight < el.scrollHeight - 1) {
        el.scrollTop = el.scrollHeight
      }
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight
      nearBottomRef.current = dist < 60
      setShowDown(dist > 24)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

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
  /**
   * 气泡内引用卡的定位请求：与输入盒引用条（`jump` prop）是**两个独立触发源**，
   * 所以各存一份、各挂一个 effect；token 自增保证「重复点同一条」也能再跳一次。
   */
  const [cardJump, setCardJump] = useState<QuoteJumpRequest | null>(null)
  const jumpQuote = useCallback((t: { seq: number | null; messageId: string | null }) => {
    setCardJump((prev) => ({ ...t, token: (prev?.token ?? 0) + 1 }))
  }, [])
  const locateQuote = useCallback((req: QuoteJumpRequest) => {
    const el = scrollRef.current
    if (el === null) return
    const selector = req.seq !== null
      ? `[data-mid="m:${req.seq}"]`
      : req.messageId !== null && req.messageId !== ''
        ? `[data-msgid="${req.messageId}"]`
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
  }, [flashClass])
  // 输入盒引用条（ChatPanel 传入）与气泡内引用卡（本组件自己点）共用同一个定位实现；
  // 两路分开监听 —— 各自是独立触发源，合成一个依赖会互相覆盖（点卡片时 prop 上的旧值会抢）。
  useEffect(() => {
    if (jump !== null && jump !== undefined) locateQuote(jump)
  }, [jump, locateQuote])
  /** 气泡里点引用卡：与输入盒引用条同一套定位（seq 优先、messageId 兜底）。 */
  useEffect(() => {
    if (cardJump !== null) locateQuote(cardJump)
  }, [cardJump, locateQuote])

  const showError = status === 'error'
  // 历史加载中：替代消息列表渲染骨架屏（两轮「提问 + 回复」占位轮廓 + 呼吸动画，
  // 与主程序「新建对话」ChatHistory 的 HistorySkeleton 同款观感；模块自包含，不复用壳内组件）。
  const showSkel = status === 'loading' && messages.length === 0
  /**
   * 2026-11-07：所有异常 / 错误 / 中断统一成「绑定出错那一轮」的行内块（对齐主程序
   * ChatHistory 的 noReplyTip），不再在列表底部堆 errBar，也不弹 toast。它是消息流里的
   * 一行终态说明，**不落库、不是消息气泡**；刷新后由同一份会话状态重算。
   * 轮次未结束（流式/执行中）一律不显示，避免中途误闪。
   */
  const stoppedIdle = !working && !turnRunning
  const terminal: { kind: 'error' | 'neutral'; text: string; retry?: () => void } | null = (() => {
    if (showError) return { kind: 'error', text: error ?? '加载失败', retry: onRetryOpen }
    if (!stoppedIdle) return null
    if (retryFailure != null) {
      return {
        kind: 'error',
        text: retryFailure.code === 'RATE_LIMIT'
          ? `模型限流（429），已自动重试 ${retryFailure.attempt}/${retryFailure.max} 次仍无回复，请稍后重试或更换模型`
          : `已自动重试 ${retryFailure.attempt}/${retryFailure.max} 次仍失败${retryFailure.message ? `：${retryFailure.message}` : ''}`,
      }
    }
    if (hardStopped === true) return { kind: 'error', text: '已停止 · 能力受限' }
    if (stopped === true) return { kind: 'neutral', text: '回复中断' }
    if (retryableText != null && retryableText !== '') {
      return { kind: 'neutral', text: '上次发送未收到回复，可重试', retry: onRetryLastMessage }
    }
    return null
  })()
  /** 终态块挂在哪一轮之后：优先 retryFailure.seq 对应的提问，否则最后一条用户消息。 */
  const terminalAnchorIndex = (() => {
    if (retryFailure != null) {
      const idx = visible.findIndex((m) => m.seq === retryFailure.seq && m.role === 'user')
      if (idx >= 0) return idx
    }
    for (let i = visible.length - 1; i >= 0; i--) if (visible[i]!.role === 'user') return i
    return -1
  })()

  return (
    <div className={styles.wrap}>
      <div className={styles.scroll} ref={attachScrollRef} onScroll={handleScroll} onWheel={armUserScroll} onTouchMove={armUserScroll} onPointerDown={armUserScroll}>
        {showSkel && <HistorySkeletonBlock />}
        {hasMore && (
          <button type="button" className={styles.loadMore} disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? '加载中…' : '加载更早'}
          </button>
        )}
        {/* 空态（2026-11-27 用户实报「点进去一片空白」）：此前这段被注释掉了 —— 首次打开一条
            刚建出来的空会话时，页面既没有消息也没有任何说明，用户分不清「这是新会话」还是
            「加载失败 / 内容丢了」。这里给一句引导，说明可以直接开口。 */}
        {!showSkel && status === 'ready' && visible.length === 0 && terminal === null && (
          <div className={styles.empty} style={{ marginTop: 24 }}>
            <div className={styles.emptyTitle}>这里还没有对话</div>
            <div className={styles.emptyBody}>直接说需求就行，或 @ 它派个活 —— 这会是这条会话的第一轮上下文。</div>
          </div>
        )}
        {/* 消息流 + 行内压缩 checkpoint 分隔线：compactions 按 seq 与可见消息交错，
            渲染在「seq 之后第一条消息」之前；落在末尾则追加到最后。不显示释放 token 数。 */}
        {(() => {
          // 2026-11-07：模型自动压缩完全静默（对齐主程序 chatProjection 的 origin 分流），
          // 只有轮外手动 /compact 才画分隔线；无 origin 的旧数据一律不显示。
          const comps = compactions.filter((c) => c.origin === 'manual').sort((a, b) => a.seq - b.seq)
          const out: ReactNode[] = []
          let ci = 0
          const terminalNode = terminal === null ? null : (
            <div
              key="terminal"
              className={`${styles.noReplyTip} ${terminal.kind === 'error' ? styles.noReplyTipError : ''}`}
              aria-label={terminal.kind === 'error' ? '回复失败' : '回复中断'}
            >
              <span className={styles.noReplyTipText}>{terminal.text}</span>
              {terminal.retry !== undefined && (
                <button type="button" className={styles.errBtn} onClick={() => terminal.retry?.()}>重试</button>
              )}
            </div>
          )
          for (let i = 0; i < visible.length; i++) {
            const m = visible[i]!
            while (ci < comps.length && m.seq !== null && comps[ci]!.seq < m.seq) {
              out.push(<CompactionDivider key={`comp:${comps[ci]!.seq}`} />)
              ci++
            }
            out.push(
              <MessageRow
                key={m.id}
                msg={m}
                sessionId={sessionId}
                showHead={m.role !== 'ai' || i === 0 || visible[i - 1]!.role !== 'ai'}
                executorName={executorName}
                executorMentionName={mentionName}
                executorAvatar={avatarNode}
                onMention={onMention}
                onQuote={onQuote}
                onJumpQuote={jumpQuote}
                onOpenTask={onOpenTask}
                showThinking={m.role === 'ai' && (working || turnRunning) && i === lastAiIndex}
                phase={phase}
                showEmptyReplyHint={m.role === 'ai' && m.text === '' && (i !== lastAiIndex || !(working || turnRunning))}
                selectionActive={selMode}
                selected={selIds.has(m.id)}
                canDelete={onDelete !== undefined}
                onToggle={toggleSel}
                onEnterSelect={enterSelect}
                modelRequestBySeq={props.modelRequestBySeq}
              />,
            )
            // 终态行内块紧跟出错那一轮，不落在列表底部。
            if (i === terminalAnchorIndex && terminalNode !== null) out.push(terminalNode)
          }
          while (ci < comps.length) {
            out.push(<CompactionDivider key={`comp:${comps[ci]!.seq}`} />)
            ci++
          }
          // 没有可见轮次可挂（或该轮不在当前窗口）→ 落到时间线末尾。
          if (terminalAnchorIndex < 0 && terminalNode !== null) out.push(terminalNode)
          return out
        })()}
        {/* working 但尚未出现任何 AI 消息（刚提交、首帧未到）：独立 pending 行补位，避免「思考执行中…」空窗。 */}
        {(working || turnRunning) && lastAiIndex === -1 && (
          <div className={styles.pendingRow}>
            <span className={styles.aiAvatar}>{avatarNode}</span>
            <div className={styles.aiMain}>
              <div className={styles.aiHead}>
                <span className={styles.aiName}>{executorName}</span>
              </div>
              <div className={styles.thinking}>
                <span className={styles.thinkingDot} />
                <span className={styles.thinkingText}>{phaseLabelOf(phase)}</span>
              </div>
            </div>
          </div>
        )}
        {/* 2026-11-07：异常 / 错误 / 中断已改为绑定轮次的行内块（见上方 terminalNode），
            底部不再堆 errBar；加载失败同样走 terminal，保证所有异常都在回复流内呈现。 */}
      </div>
      {/* 多选操作条（2026-11-01，对齐主程序 MessageSelectionBar）：贴底全宽、左「已选 N 条」、
          右红色胶囊「删除」、最右 ✕ 关闭。 */}
      {selMode && (
        <div className={styles.selBar}>
          <div className={styles.selAll}>
            <button
              type="button"
              className={styles.selAllBox}
              aria-label={allSelected ? '取消全选' : '全选'}
              onClick={toggleAll}
            >
              <span className={allSelected ? `${styles.selBox} ${styles.selBoxOn}` : styles.selBox} aria-hidden="true" />
            </button>
            <span className={styles.selAllLabel} onClick={toggleAll}>全选</span>
          </div>
          <span className={styles.selCount}>已选 <b>{selIds.size}</b> 条</span>
          <div className={styles.selActions}>
            <button
              type="button"
              className={`${styles.selBtn} ${styles.selBtnDanger}`}
              disabled={selIds.size === 0 || deleting}
              onClick={requestDelete}
            >
              <span className={styles.selBtnIcon}>{ICONS['trash']}</span>
              {deleting ? '删除中…' : '删除'}
            </button>
          </div>
          <button type="button" className={styles.selClose} aria-label="关闭" onClick={exitSelect}>✕</button>
        </div>
      )}
      {/* 回到底部：滚离底部时出现（浮动圆钮，与壳 ChatHistory .downBtn 同款观感） */}
      {showDown && messages.length > 0 && (
        <button type="button" className={styles.downBtn} title="回到底部" onClick={toBottom}>
          {ICONS['down']}
        </button>
      )}
      {/* 确认删除弹窗（2026-11-01，对齐主程序 ConfirmDialog）：fixed 蒙层不受 .wrap overflow 裁剪 */}
      {confirmOpen && (
        <div
          className={styles.confirmOverlay}
          onClick={(e) => { if (e.target === e.currentTarget) setConfirmOpen(false) }}
        >
          <div className={styles.confirmPanel} role="dialog" aria-modal="true" aria-label="确认删除">
            <div className={styles.confirmHead}>
              <span className={styles.confirmTitle}>确认删除</span>
              <button type="button" className={styles.confirmClose} aria-label="关闭" onClick={() => setConfirmOpen(false)}>✕</button>
            </div>
            <div className={styles.confirmBody}>
              即将删除选中<b>{selIds.size}</b>条消息，该轮的模型回答与工具调用会一并从模型上下文移除
              （DSH 会话里这些消息的 surface 节点会被替换为空，模型不再看见它们），删除操作<strong>不可恢复</strong>。
            </div>
            <div className={styles.confirmFooter}>
              <button type="button" className={styles.confirmGhost} onClick={() => setConfirmOpen(false)}>取消</button>
              <button type="button" className={styles.confirmDanger} disabled={deleting} onClick={() => void doDelete()}>
                {deleting ? '删除中…' : '确认'}
              </button>
            </div>
          </div>
        </div>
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

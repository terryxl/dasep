/**
 * ChatComposer —— 聊天输入盒（与壳 Chat 页同款盒型：--bg 底 + 18px 圆角圆钮）。
 *
 * 三处共用：单聊 ChatPanel / 群聊 TeamChat / 会议室 MeetingRoom。
 * 左侧 textarea（Enter 发送、Shift+Enter 换行、粘贴文件可接管），右侧竖排圆钮
 * （可选回形针上传；busy 且传了 onStop 时发送钮换「停止」）。
 * 能力全由 props 决定：不传 onPickFiles 就没有回形针，不传 onStop 就没有停止钮，
 * 不传 quote 就没有引用条，不传 mentionItems 就没有 `@` 弹层。
 *
 * **引用条（2026-10-30，照抄「新建任务」Chat 页 Composer 的做法）**：
 * 引用不是输入框里的文字，而是**附着在输入盒上沿的一行**（.chatComposer 的首行，
 * 顶部圆角随输入盒的 overflow:hidden 一起裁切）。每格 = 摘录（点它跳回原消息）+ ✕（移除该条），
 * 多条时同一行平分宽度。`<quote>` 的编码在**发送时**由 ChatPanel 用 `encodeQuotes` 拼进 payload，
 * 输入盒本身完全不感知编码格式。
 *
 * **`@` 提及弹层（2026-10-30，群聊用）**：
 * 光标前出现 `@` 且其后没有空白 = 正在 @ 人 → 在输入盒上方弹出候选层（群聊里的数字员工），
 * 继续输入即按名字前缀过滤；↑/↓ 选、Enter 选中（此时**不发送**）、Esc 关闭、点击也选中。
 * 选中 = 把 `@` 到光标的这段替换成 `@名字 `（带一个尾空格，方便接着写）。
 * 只有传了 `mentionItems` 才启用 —— 单聊/会议室不传就没有这一层。
 *
 * 发送可行性（canSend）由外层通过 sendDisabled 全权控制——组件不猜业务规则
 * （比如「有附件无正文也可发」只有单聊知道）。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import {
  ICONS, useAutoResizeTextarea, useFoldedPastes, scanMarkers, PasteMirrorContent, PasteDelButton,
  hitPasteSlotAt, syncPasteCaret, PASTE_BUBBLE_INSET,
} from '@dasep-ai/component'
import styles from './employees.module.scss'
import {
  findTaskRefSpans,
  registerTaskRef,
  groupTaskRefs,
  filterTaskRefGroups,
  registeredTaskRefTokens,
  type TaskRefOption,
} from './taskRef'
import { shouldOpenTaskRefMenu } from './taskRefMenu.model'
import { taskRefPhaseLabel, taskRefPhaseTone } from './task-status'

/** 引用条里的一格（纯展示，不含编码信息）。 */
export interface ComposerQuoteItem {
  /** 唯一 key（同一条引用重复选不叠加）。 */
  key: string
  /** 单行摘录（已压掉换行，超长由 CSS 省略）。 */
  text: string
  /** 移除这一条引用。 */
  onClose: () => void
  /** 定位回原消息；不传 = 该格不可跳（只剩 ✕ 可点）。 */
  onJump?: () => void
}

/** `@` 提及候选（群聊 = 群聊里的数字员工）。 */
export interface ComposerMentionItem {
  /** 唯一 key（员工 id）。 */
  key: string
  /** 插入正文的名字。 */
  label: string
  /**
   * 弹层里**显示**的名字（缺省 = label）。
   * 与 label 分开的原因：显示要 `昵称（名字）`（见 shared.employeeDisplayName），
   * 但插进正文的必须是能被下游按名字匹配的裸名字 —— 展示名带全角括号会对不上。
   */
  display?: string
  /** 次要说明（岗位 / 角色），可空。 */
  hint?: string
}

/**
 * 执行中追加草稿条里的一格（2026-10-30，照抄壳 Chat 页 Composer 的 followupBar 范式）：
 * 目标员工（Lead / 被 @ 者）正在执行时，真人输入的消息不直接发送，先以草稿条
 * 附着在输入盒上沿，确认后由外层排队投进运行会话。每条带 发送 / 编辑 / 关闭。
 */
export interface ComposerFollowupItem {
  id: string
  /** 已编码的待发送文本（发送时原样交给外层回调，不再二次编码）。 */
  text: string
  /** draft=待确认；sending=确认中；error=投递失败（保留待重试）。 */
  status: 'draft' | 'sending' | 'error'
  onSend: () => void
  /** 编辑：外层把文本回填输入框（本条随即移除，改完回车按普通流程重新拦截/发送）。 */
  onEdit: () => void
  onClose: () => void
}

export interface ChatComposerProps {
  value: string
  onChange: (v: string) => void
  /** Enter / 圆钮触发；组件不判空文本，能否发送由 sendDisabled 表达。
   *  参数 = 组装好的发送文本（折叠粘贴 chip 内容拼在正文前；无折叠时 == value）。
   *  外层**必须用这个参数**而不是自己读 value——否则折叠内容会丢。 */
  onSend: (composed: string) => void
  placeholder?: string
  /** 整体禁用（如查阅归档会话只读）。 */
  disabled?: boolean
  /** 仅禁用发送（textarea 仍可输入）；与 disabled 叠加。 */
  sendDisabled?: boolean
  /** 发送中 / 员工执行中：true 且传了 onStop 时发送钮换成「停止」。 */
  busy?: boolean
  onStop?: () => void
  /** 传入则渲染回形针圆钮 + 隐藏文件选择器（拖拽落区仍归外层 ChatDropZone）。 */
  onPickFiles?: (files: File[]) => void
  /** textarea 粘贴文件回调；返回 true = 已接管（阻止默认行为）。 */
  onPasteFiles?: (files: File[]) => boolean
  /**
   * 输入盒上方的悬浮附件横条（ComposerAttachments）——必须与 .chatComposer 平级、
   * 在 .chatComposerWrap 内，否则超出圆角盒的部分会被裁掉（壳里也是这个层级关系）。
   */
  attachmentsSlot?: ReactNode
  /**
   * 待发送附件横条的实测高度（2026-11-12，来自公共 `ComposerAttachments` 的 onHeight）。
   *
   * 横条是**悬浮**的（绝对定位贴在输入盒上沿、不占布局高度），所以要让上方消息区
   * 给它让出位置，否则横条会压住最后一条消息（截图里就是消息文字被 chip 挡住）。
   * 这里按实测高度给包裹层补同高的上外边距，壳 Chat 页也是这套做法。
   * 同时它也是「输入盒上两角改直角」的开关：>0 时横条与输入盒连成一块（同引用条附着观感）。
   */
  attachRailHeight?: number
  /** 待发送的引用（附着在输入盒上沿；空数组 / 不传 = 无引用条）。 */
  quote?: ReadonlyArray<ComposerQuoteItem>
  /**
   * 执行中追加草稿条（附着在输入盒上沿，引用条上方；空数组 / 不传 = 不显示）。
   * 视觉与引用条同款（.chatQuoteBar 一族），每格右侧多 发送/编辑 两个操作。
   */
  followups?: ReadonlyArray<ComposerFollowupItem>
  /** `@` 提及候选（传了才启用弹层；空数组 = 有 @ 也没人可选）。 */
  mentionItems?: ReadonlyArray<ComposerMentionItem>
  /** `#` 历史任务加载器（传了才启用；群聊=本群主任务，单聊=当前员工任务）。 */
  loadTaskRefs?: (query: string) => Promise<ReadonlyArray<TaskRefOption>>
  /**
   * 把光标移到正文末尾并聚焦（2026-11-26）：每变一次触发一次。
   * 用途 = 外层「点员工名字 @TA」把 `@名字 ` 追加进来后，光标要落在末尾，
   * 否则用户会以为没反应、还得再点一次输入框。不传 = 保持历史行为。
   */
  caretToEndToken?: number
  /**
   * 折叠粘贴 chip 数量变化回调（2026-11-05）：chip 状态在本组件内部，
   * 外层的 sendDisabled / 空文本判断需要把「只有 chip 没正文」也算作有内容时用它感知。
   */
  onFoldedChange?: (count: number) => void
  /**
   * 整块覆盖输入盒的询问确认弹层（QuestionOverlay）。必须放在 .chatComposerWrap 内、
   * 与 .chatComposer 平级 —— 放进 .chatComposer 会被它的 overflow:hidden 裁掉。
   */
  overlay?: ReactNode
}

/** 正在输入的提及 token：start = 起点下标，end = 光标，query = 之间文字。
 *  bare=true 表示**没打 @、直接敲名字**（2026-10-30 用户口径「可以直接喊名字，不用 @」）——
 *  选中后只补名字、不补 @ 前缀。 */
interface AtToken {
  start: number
  end: number
  query: string
  /** true = 裸名字（没有 `@` 前缀）；选中后只补名字。 */
  bare: boolean
}

/** 弹层最多展示几条。2026-10-30：8 → 60 —— 用户反馈「敲 @ 有些人没显示」，
 *  就是被这个上限截掉了；面板本身限高滚动（与壳弹层同款），靠滚动而不是截断。 */
const MENTION_LIMIT = 60

/** `#` 弹层状态标签类名：与任务列表状态 pill 同配色（run 绿 / wait 黄 / done 灰）。 */
function statusTagClass(tone: 'run' | 'wait' | 'done'): string {
  const toneClass = tone === 'run' ? styles.chatMentionStatusRun
    : tone === 'done' ? styles.chatMentionStatusDone
      : styles.chatMentionStatusWait
  return `${styles.chatMentionStatus} ${toneClass}`
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    value, onChange, onSend, placeholder, disabled, sendDisabled,
    busy, onStop, onPickFiles, onPasteFiles, attachmentsSlot, attachRailHeight, quote, followups, mentionItems,
    loadTaskRefs, caretToEndToken,
    onFoldedChange,
    overlay,
  } = props
  const fileInputRef = useRef<HTMLInputElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  /** 镜像层（占位气泡画在这里）：滚动随 textarea 同步。 */
  const mirrorRef = useRef<HTMLDivElement>(null)
  // 输入框随内容长高：2 行起（空态与 1 行文本等高，不跳变）、最多 12 行，超过才出滚动条。
  // `--sb`（滚动条宽度，供镜像层让位）也由 hook 在写完高度/overflow 后一并量好，
  // 否则镜像层拿的是上一帧的滚动条状态，占位气泡底色会错行。
  useAutoResizeTextarea(areaRef, value)
  const canSend = disabled !== true && sendDisabled !== true
  // 粘贴长文本（>100 行 / >2000 字）→ 折叠占位气泡（v5 内联：正文只落 nbsp 占位串，
  // 镜像层 chatInputMirror 在占位处画气泡，与正文同行）；发送时 compose 原位替换成全文。
  const folds = useFoldedPastes()
  const foldedCount = folds.items.length
  /** 正文里的全部占位区间（镜像渲染、点击/悬停命中共用）。 */
  const pasteSpans = useMemo(() => scanMarkers(value), [value, folds.items])
  /** 点击占位气泡：原位展开全文（占位串被替换），光标经 pendingCaretRef 摆位。
   *  命中用**鼠标坐标**在镜像层气泡矩形里找：点气泡本体才展开，点气泡后面的字/空白处
   *  （旧版按 caret 内含判定会误中，且点右缘反而因 caret==end 不展开、光标留在气泡里）不展开。 */
  const expandPasteAt = (slot: number | null) => {
    if (slot === null) return
    const hit = pasteSpans.find((s) => s.id === slot)
    if (hit === undefined) return
    const insert = folds.expandSlot(hit.id)
    if (insert === null) return
    onChange(value.slice(0, hit.start) + insert + value.slice(hit.end))
    pendingCaretRef.current = hit.start + insert.length
  }
  /** 悬停 ✕ 定位态：坐标相对 chatInputShell（left = 气泡左端内侧，避开圆角边框）。 */
  const [pasteDel, setPasteDel] = useState<{ slot: number; x: number; y: number } | null>(null)
  const pasteDelTimer = useRef<number | null>(null)
  /** textarea mousemove：命中占位气泡 → 定位 ✕（矩形取自镜像层 data-paste-slot span）；
   *  同时把 textarea 光标切成小手（mirror 层 pointer-events:none，cursor 借 textarea 切）。 */
  const onPasteHover = (e: ReactMouseEvent<HTMLTextAreaElement>) => {
    const shell = e.currentTarget.parentElement
    const mirror =
      shell !== null && shell !== undefined
        ? shell.querySelector<HTMLElement>('[data-paste-mirror="1"]')
        : null
    if (shell === null || shell === undefined || mirror === null || mirror === undefined) {
      e.currentTarget.style.cursor = ''
      setPasteDel(null)
      return
    }
    const shellRect = shell.getBoundingClientRect()
    let next: { slot: number; x: number; y: number } | null = null
    mirror.querySelectorAll<HTMLElement>('[data-paste-slot]').forEach((span) => {
      const r = span.getBoundingClientRect()
      if (
        e.clientX >= r.left + PASTE_BUBBLE_INSET - 2 &&
        e.clientX <= r.right - PASTE_BUBBLE_INSET + 2 &&
        e.clientY >= r.top - 2 &&
        e.clientY <= r.bottom + 2
      ) {
        next = {
          slot: Number(span.dataset.pasteSlot),
          x: r.left - shellRect.left + PASTE_BUBBLE_INSET + 2,
          y: r.top - shellRect.top + r.height / 2,
        }
      }
    })
    e.currentTarget.style.cursor = next !== null ? 'pointer' : ''
    setPasteDel(next)
  }
  /** ✕ 点击：删正文里的占位串 + 删条目。 */
  const removePasteAt = (slot: number) => {
    const hit = pasteSpans.find((s) => s.id === slot)
    if (hit !== undefined) onChange(value.slice(0, hit.start) + value.slice(hit.end))
    folds.removeSlot(slot)
    setPasteDel(null)
  }
  useEffect(() => {
    onFoldedChange?.(foldedCount)
  }, [foldedCount]) // eslint-disable-line react-hooks/exhaustive-deps -- onFoldedChange 由外层 setState 稳定提供，只按数量变化通知

  /** 当前正在输入的 `@` token（null = 弹层关闭）。 */
  const [at, setAt] = useState<AtToken | null>(null)
  /** 弹层高亮下标（↑/↓ 或鼠标悬浮）。 */
  const [atIndex, setAtIndex] = useState(0)
  /** 选中候选后要把光标摆到的位置（受控组件：等 value 落定再放）。 */
  const pendingCaretRef = useRef<number | null>(null)

  /** 正在输入的 # 历史任务 token；与 @ 弹层互斥。 */
  const [hash, setHash] = useState<{ start: number; end: number; query: string } | null>(null)
  const [hashIndex, setHashIndex] = useState(0)
  const [hashItems, setHashItems] = useState<ReadonlyArray<TaskRefOption>>([])
  const [hashLoading, setHashLoading] = useState(false)
  const [hashError, setHashError] = useState<string | null>(null)
  /** 已折叠的主任务 id 集合（主子两级：点主任务行前的箭头收起/展开其子任务）。 */
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(new Set())
  const taskRefSpans = useMemo(() => findTaskRefSpans(value), [value])

  const detectHash = (text: string, caret: number): { start: number; end: number; query: string } | null => {
    if (loadTaskRefs === undefined) return null
    // 2026-12-03：查询允许带空格（「#H5 静态」），但已选中的标签不能再被认成「正在输入 #」——
    // 否则选中后受控 textarea 紧跟的 onChange/onSelect 会让弹层自己弹回来，还把整段标签
    // 当 query 去加载（「正在加载历史任务…」）。判定见 taskRefMenu.model.ts。
    return shouldOpenTaskRefMenu(text, caret, registeredTaskRefTokens())
  }

  const taskLoaderRef = useRef(loadTaskRefs)
  taskLoaderRef.current = loadTaskRefs
  const hashQuery = hash?.query ?? null
  useEffect(() => {
    if (hashQuery === null || taskLoaderRef.current === undefined) return
    let alive = true
    setHashLoading(true)
    setHashError(null)
    void taskLoaderRef.current(hashQuery).then((items) => {
      if (alive) setHashItems(items)
    }).catch((err: unknown) => {
      if (alive) {
        setHashItems([])
        setHashError(err instanceof Error ? err.message : String(err))
      }
    }).finally(() => { if (alive) setHashLoading(false) })
    return () => { alive = false }
  }, [hashQuery])

  /** 扁平分组后的主子树（主任务按最新时间排，子任务归到名下）。 */
  const hashGroups = useMemo(() => groupTaskRefs(hashItems), [hashItems])
  /** 按查询过滤后的可见序列：主 + 未折叠的子任务，键盘上下/回车在这个序列上走。 */
  const hashFiltered = useMemo(() => {
    const q = hash?.query.trim().toLowerCase() ?? ''
    return filterTaskRefGroups(hashGroups, q, collapsedIds)
  }, [hashGroups, hash?.query, collapsedIds])
  const hashCandidates = hashFiltered.flat
  const hashActive = hashCandidates.length === 0 ? 0 : Math.min(hashIndex, hashCandidates.length - 1)
  /** flat 序列里各任务的下标（高亮定位用）。 */
  const flatIndexById = useMemo(() => new Map(hashCandidates.map((r, i) => [r.id, i])), [hashCandidates])

  const toggleHashGroup = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const pickTaskRef = (task: TaskRefOption) => {
    if (hash === null) return
    const token = registerTaskRef(task)
    const before = value.slice(0, hash.start)
    const after = value.slice(hash.end)
    const inserted = `${token} `
    onChange(`${before}${inserted}${after}`)
    pendingCaretRef.current = before.length + inserted.length
    setHash(null)
    setHashIndex(0)
    setCollapsedIds(new Set())
  }

  /**
   * 从光标往前扫：最近一个 `@` 与光标之间**不含空白** = 正在 @ 人。
   * 没配 mentionItems 时恒为 null（会议室等不传就完全不启用）。
   * 注：**不做**「裸名字弹层」——用户口径是「群里直接叫昵称也等同于 @」，
   * 那属于**服务端分派**（parseMentions 认昵称），不是输入框弹层，别在这里加。
   */
  const detectAt = (text: string, caret: number): AtToken | null => {
    if (mentionItems === undefined || mentionItems.length === 0) return null
    const upto = text.slice(0, caret)
    const m = /@([^@\s]*)$/.exec(upto)
    if (m === null) return null
    const query = m[1] ?? ''
    return { start: caret - query.length - 1, end: caret, query, bare: false }
  }

  /** 候选：按 query 过滤（空 query = 列全部），最多 MENTION_LIMIT 条。 */
  const candidates = useMemo<ReadonlyArray<ComposerMentionItem>>(() => {
    if (at === null || mentionItems === undefined) return []
    const q = at.query.trim().toLowerCase()
    const hit = q === '' ? mentionItems : mentionItems.filter((m) => (m.display ?? m.label).toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
    return hit.slice(0, MENTION_LIMIT)
  }, [at, mentionItems])

  /** 选中一条候选：把 token 整段换成 `@名字 `（裸名字触发时只补 `名字 `），光标摆到插入点之后。 */
  const pickMention = (item: ComposerMentionItem) => {
    if (at === null) return
    const before = value.slice(0, at.start)
    const after = value.slice(at.end)
    const inserted = at.bare ? `${item.label} ` : `@${item.label} `
    onChange(`${before}${inserted}${after}`)
    pendingCaretRef.current = before.length + inserted.length
    setAt(null)
    setHash(null)
    setAtIndex(0)
  }

  // 受控组件：value 落定后再放光标（直接放会被夹回旧长度）
  useEffect(() => {
    const pos = pendingCaretRef.current
    if (pos === null) return
    pendingCaretRef.current = null
    const el = areaRef.current
    if (el === null) return
    el.focus()
    el.setSelectionRange(pos, pos)
    // 光标停在占位气泡里时藏掉竖线 caret（粘贴后光标正落在占位串末尾）
    syncPasteCaret(el, scanMarkers(el.value))
  }, [value])

  // 外层要求「光标到末尾 + 聚焦」（2026-11-26，点员工名字 @TA 后）：值每变一次触发一次。
  // 依赖只看 token，不看 value —— 否则用户每敲一个字都会被强行拽到末尾。
  useEffect(() => {
    if (caretToEndToken === undefined) return
    const el = areaRef.current
    if (el === null) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [caretToEndToken])

  const activeIndex = candidates.length === 0 ? 0 : Math.min(atIndex, candidates.length - 1)
  /** 有附件横条：给它让出实测高度，并把输入盒上两角改直角 → 与横条连成一块。 */
  const attachOn = attachRailHeight !== undefined && attachRailHeight > 0
  const mirrorContent = useMemo(() => {
    const out: ReactNode[] = []
    let cursor = 0
    for (const span of taskRefSpans) {
      if (span.start > cursor) out.push(<PasteMirrorContent key={`p-${cursor}`} text={value.slice(cursor, span.start)} items={folds.items} />)
      out.push(
        <span key={`t-${span.start}`} className={styles.chatTaskMark}>
          {span.token}
        </span>,
      )
      cursor = span.end
    }
    if (cursor < value.length || taskRefSpans.length === 0) out.push(<PasteMirrorContent key={`p-${cursor}`} text={value.slice(cursor)} items={folds.items} />)
    return out
  }, [taskRefSpans, value, folds.items])

  return (
    <div
      className={styles.chatComposerWrap}
      data-attach={attachOn ? 'on' : undefined}
      style={attachOn ? { marginTop: attachRailHeight } : undefined}
    >
      {attachmentsSlot}
      {/* # 历史任务：主子两级，主任务按最新时间排序，主任务行可折叠子任务。 */}
      {hash !== null && (
        <div className={styles.chatMentionMenu} role="listbox" aria-label="# 历史任务">
          <div className={styles.chatMentionHead}>{ICONS['filecheck']}历史任务（主任务 · 最新优先）</div>
          {hashLoading ? (
            <div className={styles.chatMentionEmpty}>正在加载历史任务…</div>
          ) : hashError !== null ? (
            <div className={styles.chatMentionEmpty}>加载失败：{hashError}</div>
          ) : hashFiltered.groups.length === 0 ? (
            <div className={styles.chatMentionEmpty}>没有匹配的历史任务</div>
          ) : (
            hashFiltered.groups.map((g) => {
              const rootIdx = flatIndexById.get(g.task.id) ?? -1
              const rootOn = rootIdx === hashActive
              const collapsed = collapsedIds.has(g.task.id)
              return (
                <div key={g.task.id}>
                  <div className={rootOn ? `${styles.chatMentionItem} ${styles.chatMentionItemOn}` : styles.chatMentionItem}>
                    {g.children.length > 0 ? (
                      <button
                        type="button"
                        aria-label={collapsed ? '展开子任务' : '收起子任务'}
                        className={styles.chatMentionArrow}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleHashGroup(g.task.id)
                        }}
                      >
                        {collapsed ? '▸' : '▾'}
                      </button>
                    ) : (
                      <span className={styles.chatMentionArrow} />
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={rootOn}
                      className={styles.chatMentionSelect}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHashIndex(rootIdx)}
                      onClick={() => pickTaskRef(g.task)}
                      title={`分配者：${g.task.assignerName} → 执行者：${g.task.assigneeName}`}
                    >
                      <span className={styles.chatMentionName}>{g.task.title}</span>
                      <span className={styles.chatMentionHint}>{g.task.assignerName} → {g.task.assigneeName}</span>
                      {/* 状态标签（2026-12-05）：口径与任务板统一，放在负责人之后、同一行末尾。 */}
                      <span className={statusTagClass(taskRefPhaseTone(g.task))} title={taskRefPhaseLabel(g.task)}>
                        {taskRefPhaseLabel(g.task)}
                      </span>
                    </button>
                  </div>
                  {!collapsed && g.children.map((child) => {
                    const cIdx = flatIndexById.get(child.id) ?? -1
                    const cOn = cIdx === hashActive
                    return (
                      <button
                        key={child.id}
                        type="button"
                        role="option"
                        aria-selected={cOn}
                        className={cOn ? `${styles.chatMentionItem} ${styles.chatMentionItemOn} ${styles.chatMentionChild}` : `${styles.chatMentionItem} ${styles.chatMentionChild}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setHashIndex(cIdx)}
                        onClick={() => pickTaskRef(child)}
                        title={`分配者：${child.assignerName} → 执行者：${child.assigneeName}`}
                      >
                        <span className={styles.chatMentionName}>{child.title}</span>
                        <span className={styles.chatMentionHint}>{child.assignerName} → {child.assigneeName}</span>
                        <span className={statusTagClass(taskRefPhaseTone(child))} title={taskRefPhaseLabel(child)}>
                          {taskRefPhaseLabel(child)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )
            })
          )}
        </div>
      )}
      {/* @ 提及弹层：贴在输入盒上沿往外弹（在 .chatComposer 之外，避免被圆角/overflow 裁掉） */}
      {at !== null && (
        <div className={styles.chatMentionMenu} role="listbox" aria-label="@ 数字员工">
          {/* 分组标题：与「新建任务」的 `/`、`@` 弹层同款（粘顶标题 + 小图标） */}
          <div className={styles.chatMentionHead}>{ICONS['user']}数字员工</div>
          {candidates.length === 0 ? (
            <div className={styles.chatMentionEmpty}>没有匹配的数字员工</div>
          ) : (
            candidates.map((m, i) => (
              <button
                key={m.key}
                type="button"
                role="option"
                aria-selected={i === activeIndex}
                className={i === activeIndex ? `${styles.chatMentionItem} ${styles.chatMentionItemOn}` : styles.chatMentionItem}
                // 用 mousedown 拦掉默认行为：否则 textarea 先 blur、弹层先关，click 就点不到了
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setAtIndex(i)}
                onClick={() => pickMention(m)}
              >
                <span className={styles.chatMentionName}>{m.display ?? m.label}</span>
                {m.hint !== undefined && m.hint !== '' && (
                  <span className={styles.chatMentionHint}>{m.hint}</span>
                )}
              </button>
            ))
          )}
        </div>
      )}
      <div className={styles.chatComposer}>
        {/* 执行中追加草稿条：引用条上方，同款视觉；发送失败前缀标记，sending 时发送钮置灰 */}
        {followups !== undefined && followups.length > 0 && (
          <div className={styles.chatQuoteBar}>
            {followups.map((it) => (
              <div key={it.id} className={styles.chatQuoteItem} title="执行中追加：对方当前轮结束后自动收到">
                <span className={styles.chatQuoteText}>
                  {it.status === 'error' ? `[投递失败] ${it.text}` : it.text}
                </span>
                <button
                  type="button"
                  className={styles.chatQuoteClose}
                  aria-label="发送这条追加消息"
                  title={it.status === 'sending' ? '投递中…' : '发送'}
                  disabled={it.status === 'sending'}
                  onClick={it.onSend}
                >
                  {ICONS['send']}
                </button>
                <button
                  type="button"
                  className={styles.chatQuoteClose}
                  aria-label="编辑这条追加消息"
                  title="编辑（回填输入框）"
                  disabled={it.status === 'sending'}
                  onClick={it.onEdit}
                >
                  {ICONS['pencil']}
                </button>
                <button
                  type="button"
                  className={styles.chatQuoteClose}
                  aria-label="取消这条追加消息"
                  title="取消"
                  onClick={it.onClose}
                >
                  {ICONS['close']}
                </button>
              </div>
            ))}
          </div>
        )}
        {/* 引用条：附着在输入盒上沿（首行，顶部圆角随输入盒裁切）—— 与新建任务同款 */}
        {quote !== undefined && quote.length > 0 && (
          <div className={styles.chatQuoteBar}>
            {quote.map((it) => (
              <div key={it.key} className={styles.chatQuoteItem}>
                {/* 整格可点：定位回被引用的原消息（不取消引用）；✕ 只移除这一条 */}
                <button
                  type="button"
                  className={styles.chatQuoteJump}
                  onClick={() => it.onJump?.()}
                  disabled={it.onJump === undefined}
                  title={it.onJump !== undefined ? '定位到被引用的原消息' : undefined}
                >
                  <span className={styles.chatQuoteText}>{it.text}</span>
                </button>
                <button
                  type="button"
                  className={styles.chatQuoteClose}
                  aria-label="取消引用"
                  title="取消引用"
                  onClick={it.onClose}
                >
                  {ICONS['close']}
                </button>
              </div>
            ))}
          </div>
        )}
        <div className={styles.chatInputArea}>
          {/* 内层壳：镜像层 + textarea + 悬停 ✕（占位气泡的定位基准），
              右侧竖排按钮仍是 chatInputArea 的直接子节点、贴底对齐 */}
          <div className={styles.chatInputShell}>
            {/* 镜像层：文字透明，只画粘贴占位气泡（v5 内联 —— 气泡与正文同行）；
                字体/内边距/行高逐项对齐 .chatInput，滚动随 textarea 同步 */}
            <div className={styles.chatInputMirror} data-paste-mirror="1" aria-hidden="true" ref={mirrorRef}>
              {mirrorContent}
            </div>
            <textarea
            ref={areaRef}
            className={styles.chatInput}
            rows={1}
            value={value}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => {
              // 一开始打字就无条件恢复竖线光标（打字时光标必然移出占位串内部）
              e.currentTarget.style.caretColor = ''
              const next = e.target.value
              onChange(next)
              // 输入变化即重算触发符，@ 与 # 互斥。
              const nextAt = detectAt(next, e.target.selectionStart)
              setAt(nextAt)
              setHash(nextAt === null ? detectHash(next, e.target.selectionStart) : null)
              setAtIndex(0)
              setHashIndex(0)
            }}
            // 光标移动 / 点击也重算（ArrowLeft 走进已有 @ token 时同样要弹）
            onSelect={(e) => {
              const nextAt = detectAt(e.currentTarget.value, e.currentTarget.selectionStart)
              setAt(nextAt)
              setHash(nextAt === null ? detectHash(e.currentTarget.value, e.currentTarget.selectionStart) : null)
              syncPasteCaret(e.currentTarget, pasteSpans)
            }}
            onBlur={() => window.setTimeout(() => { setAt(null); setHash(null) }, 120)}
            onClick={(e) => {
              // 点击占位气泡（按鼠标坐标命中气泡矩形）→ 原位展开全文；点别处不展开
              const el = e.currentTarget
              const mirror = el.parentElement?.querySelector<HTMLElement>('[data-paste-mirror="1"]') ?? null
              const slot = hitPasteSlotAt(mirror, e.clientX, e.clientY)
              if (slot !== null) expandPasteAt(slot)
              else syncPasteCaret(el, pasteSpans)
            }}
            onMouseMove={onPasteHover}
            onMouseLeave={() => {
              // 移出 textarea 后 ✕ 稍候自清（立刻清会与「移向 ✕」打架）
              if (pasteDelTimer.current !== null) window.clearTimeout(pasteDelTimer.current)
              pasteDelTimer.current = window.setTimeout(() => setPasteDel(null), 400)
            }}
            onScroll={(e) => {
              if (mirrorRef.current !== null) mirrorRef.current.scrollTop = e.currentTarget.scrollTop
            }}
            onPaste={(e) => {
              // 长文本粘贴 → 折叠成占位气泡（正文只落 nbsp 占位串）；然后才是文件接管
              const marker = folds.intercept(e)
              if (marker !== null) {
                const el = e.currentTarget
                const start = el.selectionStart ?? value.length
                const end = el.selectionEnd ?? start
                onChange(value.slice(0, start) + marker + value.slice(end))
                pendingCaretRef.current = start + marker.length
                return
              }
              const files = Array.from(e.clipboardData?.files ?? [])
              if (files.length > 0 && onPasteFiles?.(files) === true) e.preventDefault()
            }}
            onKeyDown={(e) => {
              // # 历史任务弹层键盘优先；与 @ 互斥。
              if (hash !== null && hashCandidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setHashIndex((i) => (i + 1) % hashCandidates.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setHashIndex((i) => (i - 1 + hashCandidates.length) % hashCandidates.length)
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  const hit = hashCandidates[hashActive]
                  if (hit !== undefined) pickTaskRef(hit)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setHash(null)
                  return
                }
              }
              // 弹层开着时键盘归弹层：↑/↓ 选、Enter 选中、Esc 关闭（此时 Enter 不发送）
              if (at !== null && candidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAtIndex((i) => (i + 1) % candidates.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAtIndex((i) => (i - 1 + candidates.length) % candidates.length)
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  const hit = candidates[activeIndex]
                  if (hit !== undefined) pickMention(hit)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setAt(null)
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (canSend) {
                  onSend(folds.compose(value))
                  // 乐观清（与外层清草稿同策略）；发送失败时外层会把合成文本回填输入框
                  folds.clear()
                }
              }
            }}
          />
            {/* 悬停占位气泡时的 ✕（盖在 textarea 上层；left = 气泡左端内侧，避开圆角边框） */}
            {pasteDel !== null && (
              <PasteDelButton
                x={pasteDel.x}
                y={pasteDel.y}
                onDelete={() => removePasteAt(pasteDel.slot)}
                onKeep={() => {
                  if (pasteDelTimer.current !== null) {
                    window.clearTimeout(pasteDelTimer.current)
                    pasteDelTimer.current = null
                  }
                }}
                onLeave={() => setPasteDel(null)}
              />
            )}
          </div>
          <div className={styles.chatSideActions}>
            {onPickFiles !== undefined && (
              <button
                type="button"
                className={styles.chatPlusRound}
                disabled={disabled}
                aria-label="上传文件"
                title="上传文件或图片（也可把文件直接拖到窗口里）"
                onClick={() => fileInputRef.current?.click()}
              >
                {ICONS['paperclip']}
              </button>
            )}
            {/* 生成中：输入框为空 → 显示「停止」并走 onStop；一旦用户又输入了内容
                → 切回「发送」（点击走 onSend，外层决定直发还是入草稿条/队列）。
                非生成中：始终「发送」。 */}
            {(busy === true && onStop !== undefined && !(value.trim().length > 0 || folds.items.length > 0)) ? (
              <button
                type="button"
                className={styles.chatSendRound}
                aria-label="停止"
                title="停止"
                onClick={onStop}
              >
                {ICONS['stop']}
              </button>
            ) : (
              <button
                type="button"
                className={styles.chatSendRound}
                /* 生成中（busy）放开可点性：无输入→停止可点（能中断），有输入→发送可点
                   （提交追加/草稿，由外层决定直发还是入队）；非生成中维持 !canSend 置灰。 */
                disabled={busy === true ? false : !canSend}
                aria-label="发送"
                title="发送"
                onClick={() => {
                  onSend(folds.compose(value))
                  folds.clear()
                }}
              >
                {ICONS['send']}
              </button>
            )}
          </div>
        </div>
      </div>
      {onPickFiles !== undefined && (
        /* 系统文件选择器本体隐藏，只由回形针圆钮代为点击 */
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className={styles.chatFileInput}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) onPickFiles(files)
            e.target.value = '' // 复位，允许再次选择同一个文件
          }}
        />
      )}
      {/* 询问确认弹层：与输入盒平级，absolute 覆盖整个 .chatComposerWrap */}
      {overlay}
    </div>
  )
}

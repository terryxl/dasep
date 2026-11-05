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
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ICONS, useFoldedPastes, FoldPasteChips } from '@dasep-ai/component'
import styles from './employees.module.scss'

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
  /** 待发送的引用（附着在输入盒上沿；空数组 / 不传 = 无引用条）。 */
  quote?: ReadonlyArray<ComposerQuoteItem>
  /**
   * 执行中追加草稿条（附着在输入盒上沿，引用条上方；空数组 / 不传 = 不显示）。
   * 视觉与引用条同款（.chatQuoteBar 一族），每格右侧多 发送/编辑 两个操作。
   */
  followups?: ReadonlyArray<ComposerFollowupItem>
  /** `@` 提及候选（传了才启用弹层；空数组 = 有 @ 也没人可选）。 */
  mentionItems?: ReadonlyArray<ComposerMentionItem>
  /**
   * 折叠粘贴 chip 数量变化回调（2026-11-05）：chip 状态在本组件内部，
   * 外层的 sendDisabled / 空文本判断需要把「只有 chip 没正文」也算作有内容时用它感知。
   */
  onFoldedChange?: (count: number) => void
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

export function ChatComposer(props: ChatComposerProps) {
  const {
    value, onChange, onSend, placeholder, disabled, sendDisabled,
    busy, onStop, onPickFiles, onPasteFiles, attachmentsSlot, quote, followups, mentionItems,
    onFoldedChange,
  } = props
  const fileInputRef = useRef<HTMLInputElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const canSend = disabled !== true && sendDisabled !== true
  // 粘贴长文本（>5 行 / >500 字）→ 折叠 chip（与主程序聊天共用同一公共组件）；
  // 发送时 folds.compose(value) 把折叠内容拼在正文前。
  const folds = useFoldedPastes()
  const foldedCount = folds.items.length
  /**
   * 点击折叠气泡：把全文插回输入框（光标处），气泡移除 —— 发出去就是普通文本。
   * 复用受控组件的 pendingCaretRef 机制：onChange 落值后由既有 effect 摆光标、聚焦。
   */
  const expandFold = (id: string, insert: string) => {
    folds.remove(id)
    const el = areaRef.current
    const start = el?.selectionStart ?? value.length
    const end = el?.selectionEnd ?? start
    onChange(value.slice(0, start) + insert + value.slice(end))
    pendingCaretRef.current = start + insert.length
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
  }, [value])

  const activeIndex = candidates.length === 0 ? 0 : Math.min(atIndex, candidates.length - 1)

  return (
    <div className={styles.chatComposerWrap}>
      {attachmentsSlot}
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
        {/* 折叠的粘贴内容：>5 行 / >500 字的粘贴文本收纳成气泡，点击展开进输入框；发送按普通文本 */}
        <FoldPasteChips items={folds.items} onRemove={folds.remove} onExpand={expandFold} />
        <div className={styles.chatInputArea}>
          <textarea
            ref={areaRef}
            className={styles.chatInput}
            value={value}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value
              onChange(next)
              // 输入变化即重算 @ token，并把高亮复位到第一条
              setAt(detectAt(next, e.target.selectionStart))
              setAtIndex(0)
            }}
            // 光标移动 / 点击也重算（ArrowLeft 走进已有 @ token 时同样要弹）
            onSelect={(e) => setAt(detectAt(e.currentTarget.value, e.currentTarget.selectionStart))}
            onBlur={() => window.setTimeout(() => setAt(null), 120)}
            onPaste={(e) => {
              // 长文本粘贴 → 折叠成 chip（不插入 textarea）；然后才是文件接管
              if (folds.intercept(e)) return
              const files = Array.from(e.clipboardData?.files ?? [])
              if (files.length > 0 && onPasteFiles?.(files) === true) e.preventDefault()
            }}
            onKeyDown={(e) => {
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
            {busy === true && onStop !== undefined ? (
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
                disabled={!canSend}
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
    </div>
  )
}

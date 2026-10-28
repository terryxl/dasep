/**
 * 单聊窗口（微信式：头像+名字 头部 / 消息气泡流 / 底部输入框）—— 从 Employees.tsx 拆出的独立组件。
 *
 * S8 冷恢复闭环：「单聊」→ chatOpen 幂等（复用可继续会话或新建）→ 发送（chatSend 投喂 +
 * 已受理反馈；发送失败提示「重建会话」）。流式回复视图归 S16 团队聊天室，本面板只做投喂闭环。
 *
 * 自持状态：会话（chatOpen 结果）、输入草稿、本地气泡记录、发送/错误提示、待发送附件。
 * 挂载即 chatOpen（父级以 employeeId 为 key 渲染，切换员工 = 重挂载 = 重新开会话，
 * 与原实现「切换即清空窗口」行为一致）；附件暂存桶走全局 draftAttachments store（按员工 id 分桶）。
 */
import { useEffect, useRef, useState } from 'react'
import {
  ICONS,
  // 附件通路（与壳 Chat 页同源）：拖拽容器 + 待发送横条 + 暂存/上传动作
  ChatDropZone,
  ComposerAttachments,
  useChatAttachments,
  composeFileRefs,
} from '@dasep-ai/component'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeChatOpenResult } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { fmtTime } from './shared'
import styles from './employees.module.scss'

export default function ChatPanel({ employeeId, employee, rpc }: {
  employeeId: string
  /** 当前员工详情（头部展示名字/在线状态；查不到时降级显示 id）。 */
  employee: EmployeeDetail | null
  rpc: EmployeeRpc
}) {
  const [chatSession, setChatSession] = useState<EmployeeChatOpenResult | null>(null)
  const [chatBusy, setChatBusy] = useState(false)
  const [chatError, setChatError] = useState<string | null>(null)
  const [chatSent, setChatSent] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  // 单聊窗口消息气泡流（本地记录已发送消息；DSH 侧回复暂无法经 RPC 拉取，发送状态见 chatSent）
  const [chatHistory, setChatHistory] = useState<{ id: string; text: string; at: number; files: string[] }[]>([])
  /**
   * 单聊输入框的「待发送附件」暂存桶（与壳 Chat 页同源的 store/composerDraft）。
   * 桶键 = 当前单聊的员工 id —— 窗口身份就是员工：切到另一个员工 → 换桶（不串窗）。
   * 和壳里一样**发送时才上传**：那时 chatOpen 已经把真实 sessionId 拿回来了。
   */
  const attachments = useChatAttachments(employeeId)
  /** 「添加附件」按钮背后那个隐藏的系统文件选择器。 */
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 挂载即开会话：chatOpen 幂等（复用可继续会话 / 新建）。冷恢复 = 复用即继续。
  useEffect(() => {
    let alive = true
    setChatBusy(true)
    setChatError(null)
    setChatSent(null)
    setChatSession(null)
    setDraft('')
    setChatHistory([])
    rpc.chatOpen(employeeId)
      .then((session) => { if (alive) setChatSession(session) })
      .catch((err) => { if (alive) setChatError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (alive) setChatBusy(false) })
    return () => { alive = false }
  }, [employeeId, rpc])

  /**
   * 投喂一条消息（chat/send，可带附件）：persona / 能力白名单在该会话装配链上生效。
   *
   * 附件分两类，与壳 Chat 页完全同款：
   *  - **工作区文件引用**（`hostPath`）：宿主机上本来就有，**不上传**，由 composeFileRefs
   *    把路径原样拼成 `@路径` 加在正文前，模型自己用 read 去读；
   *  - **本地文件**（拖拽 / 「+」选择 / 粘贴）：此刻才上传（会话 id 已就绪）→ receiptId，
   *    作为 `file` 片与正文片一起进 content 数组。
   *
   * 上传失败不吞：serialize 会标记那一枚为 error 并抛出，这里把气泡留在输入框里让用户重试。
   */
  const sendMessage = async () => {
    if (chatSession === null || chatBusy) return
    const text = draft.trim()
    // 允许「只发附件不打字」（正文可空），但正文与附件不能同时为空
    if (text === '' && attachments.items.length === 0) return
    setChatBusy(true)
    setChatError(null)
    setChatSent(null)
    try {
      const body = composeFileRefs(attachments.fileRefs(), text)
      const parts = await attachments.serialize(chatSession.sessionId)
      const out = await rpc.chatSend(employeeId, body, parts)
      // 本地记录消息气泡（DSH 回复不落 SQLite，聊天窗口先展示已发送消息 + 受理状态）
      setChatHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}:${employeeId}`,
          text: body,
          at: Date.now(),
          files: attachments.items.map((it) => it.name),
        },
      ])
      setChatSent(
        parts.length > 0
          ? `已受理（会话 ${out.sessionId}）· 附件 ${parts.length} 个已上传`
          : `已受理（会话 ${out.sessionId}）`,
      )
      setDraft('')
      attachments.clear()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setChatError(`发送失败：${msg}。会话可能已失效，可点「重建会话」换新会话后重试。`)
    } finally {
      setChatBusy(false)
    }
  }

  /** 粘贴文件/图片 → 待发送附件（与拖拽同一条通路）。纯文本粘贴不接管。 */
  const onPasteFiles = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (files.length === 0) return
    e.preventDefault()
    attachments.addFiles(files)
  }

  return (
    /* ChatDropZone = 拖拽落区（与壳 Chat 页同款组件，落下的文件直接进待发送横条）。 */
    <ChatDropZone className={styles.chatPanel} onAddFiles={attachments.addFiles}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">👤</span>
        <span className={styles.chatTitle}>
          {employee?.name ?? employeeId}
          <span className={employee?.status === 'active' ? styles.chatSubOn : styles.chatSubOff}>
            {employee?.status === 'active' ? '在线' : '已停用'}
          </span>
        </span>
      </div>
      <div className={styles.chatMsgList}>
        {chatHistory.length === 0 ? (
          <div className={styles.chatEmptyHint}>开始对话吧——给员工派活儿，persona 与能力白名单已注入该会话。</div>
        ) : (
          chatHistory.map((m) => (
            <div key={m.id} className={styles.chatMsgRow}>
              <span className={styles.chatMsgTime}>{fmtTime(m.at)}</span>
              <span className={styles.chatMsgBubble}>
                {m.text}
                {/* 本条带的附件：气泡底下列文件名（图片走缩略图，非图片只列名字，
                    与壳里待发送横条的 chip 语义保持一致）。 */}
                {m.files.length > 0 && (
                  <span className={styles.chatMsgFiles}>
                    {m.files.map((n) => (
                      <span key={n} className={styles.chatMsgFile}>
                        📎 {n}
                      </span>
                    ))}
                  </span>
                )}
              </span>
            </div>
          ))
        )}
      </div>
      {chatError !== null && <div className={styles.chatError}>{chatError}</div>}
      {chatSent !== null && <div className={styles.chatSent}>{chatSent}</div>}
      {/* 输入框盒：与壳 Chat 页同一个盒型（--bg 底 + 同色 1px 占位边 + 18px 圆角、
            内部无描边）—— 左侧 textarea，右侧竖排两颗圆钮（上回形针上传 / 下发送）。 */}
      <div className={styles.chatComposerWrap}>
        {/* 待发送附件横条：悬浮在输入盒上沿之外（横条自身 absolute + bottom:100%）。
            ⚠️ 必须与下面有 overflow:hidden 的 .chatComposer 平级、不能塞进去，
            否则超出圆角盒的部分会被裁掉（壳里也是这个层级关系）。 */}
        <ComposerAttachments items={attachments.items} onRemove={attachments.remove} />
        <div className={styles.chatComposer}>
          <div className={styles.chatInputArea}>
            <textarea
              className={styles.chatInput}
              value={draft}
              placeholder="给员工派活儿…（可把文件拖到这里，或点右侧回形针上传）"
              onChange={(e) => setDraft(e.target.value)}
              // 粘贴图片/文件 → 直接变待发送附件（与拖拽同一条通路）
              onPaste={onPasteFiles}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void sendMessage()
                }
              }}
            />
            {/* 右侧竖排圆钮：上回形针（= 上传文件）、下发送（品牌渐变实心圆，与壳同尺寸）。 */}
            <div className={styles.chatSideActions}>
              <button
                type="button"
                className={styles.chatPlusRound}
                disabled={chatBusy}
                aria-label="上传文件"
                title="上传文件或图片（也可把文件直接拖到窗口里）"
                onClick={() => fileInputRef.current?.click()}
              >
                {ICONS['paperclip']}
              </button>
              <button
                type="button"
                className={styles.chatSendRound}
                disabled={chatBusy || chatSession === null || (draft.trim() === '' && attachments.items.length === 0)}
                aria-label="发送"
                title="发送"
                onClick={() => void sendMessage()}
              >
                {ICONS['send']}
              </button>
            </div>
          </div>
        </div>
        {/* 系统文件选择器本体隐藏，只由回形针圆钮代为点击 */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className={styles.chatFileInput}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) attachments.addFiles(files)
            e.target.value = '' // 复位，允许再次选择同一个文件
          }}
        />
      </div>
    </ChatDropZone>
  )
}

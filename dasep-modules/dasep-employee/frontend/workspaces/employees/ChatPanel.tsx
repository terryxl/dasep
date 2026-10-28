/**
 * 单聊窗口（微信式：头像+名字 头部 / 消息气泡流 / 底部输入框）—— 从 Employees.tsx 拆出的独立组件。
 *
 * S8 冷恢复闭环：「单聊」→ chatOpen 幂等（复用可继续会话或新建）→ 发送 → 流式收到回复。
 *
 * **P0（本次）：会话流水正式接通。** 原先此处只有一个本地 `chatHistory` state 记录「已发送」的消息，
 * DSH 侧回复拿不到（旧注释直接写明「DSH 侧回复暂无法经 RPC 拉取」）—— 也就是「发了看不到回复」。现在改为：
 *  1. 挂载即 `rpc.chatOpen(employeeId)`：唯一的会话创建入口（后端负责幂等 open、写员工↔会话映射、
 *     员工模型装配；前端绝不自己 createSession —— 那会造出不在映射表里的孤儿会话）；
 *  2. 拿真实 `sessionId` 交给 `useChatSession`：follow `session/follow` 实时流拿到 assistant 流式输出，
 *     `session/page` 翻页拿更早历史，`session/prompt` 提交 —— 与壳 Chat 页**同一条链路**；
 *  3. 渲染交给 dasep-component 的 `ChatHistory`（懒加载）：markdown、工具过程、已停止标记、
 *     「加载更早消息」、贴底、虚拟列表全部复用，本模块不再自绘气泡。
 *
 * **为什么不再走 `rpc.chatSend`**：两条路最终同一个 `session/prompt`，但 `chatSend` 只回一张受理回执，
 * 回复必须靠 follow 流才看得见；`useChatSession.submit` 把「提交 + 乐观气泡 + 流订阅 + 超时重试 +
 * 并发闸门」打包好了。persona / 能力白名单是 **host 装配插件**在该会话装配链上注入的，与谁提交无关，
 * 换成直发没有语义损失。
 *
 * 自持状态：会话 open 结果、输入草稿、打开/发送错误提示、待发送附件、链路视图切换。
 * 挂载即 chatOpen（父级以 employeeId 为 key 渲染，切换员工 = 重挂载 = 重新开会话）；
 * 附件暂存桶走全局 draftAttachments store（按员工 id 分桶）。
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import {
  ICONS,
  // 附件通路（与壳 Chat 页同源）：拖拽容器 + 待发送横条 + 暂存/上传动作
  ChatDropZone,
  ComposerAttachments,
  useChatAttachments,
  composeFileRefs,
  // 模型调用链 / 会话流水 / 消息列表：三件全部与「新建任务聊天窗口」同一套，
  // 所以员工侧看到的口径（链路条目、轮次切分、气泡样式）与那边逐字一致。
  useModelChainEnabled,
  useChatSession,
  useMessageSelection,
  ChainLog,
} from '@dasep-ai/component'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeChatOpenResult } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/**
 * 消息流渲染层：`ChatHistory` 是重依赖（虚拟列表 + markdown 渲染 + 过程投影），
 * 单独成 chunk、首次进单聊才拉取 —— 与「面板全部懒加载」的口径一致。
 */
const ChatHistory = lazy(async () => ({
  default: (await import('@dasep-ai/component')).ChatHistory,
}))

export default function ChatPanel({ employeeId, employee, rpc }: {
  employeeId: string
  /** 当前员工详情（头部展示名字/在线状态；查不到时降级显示 id）。 */
  employee: EmployeeDetail | null
  rpc: EmployeeRpc
}) {
  /** chatOpen 结果（含真实 DSH sessionId）；null = 尚未就绪或打开失败。 */
  const [chatSession, setChatSession] = useState<EmployeeChatOpenResult | null>(null)
  /** 会话打开阶段的错误（员工停用 / DSH 会话服务未装配等）；发送/流的错误由 hook 自己持有。 */
  const [chatError, setChatError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  /**
   * 单聊输入框的「待发送附件」暂存桶（与壳 Chat 页同源的 store/composerDraft）。
   * 桶键 = 当前单聊的员工 id —— 窗口身份就是员工：切到另一个员工 → 换桶（不串窗）。
   * 和壳里一样**发送时才上传**：那时 chatOpen 已经把真实 sessionId 拿回来了。
   */
  const attachments = useChatAttachments(employeeId)
  /** 「添加附件」按钮背后那个隐藏的系统文件选择器。 */
  const fileInputRef = useRef<HTMLInputElement>(null)

  /**
   * 模型调用链开关（设置 · 通用 · 模型调用链；真源 = config.yml 的 `modelChainEnabled`，
   * 由壳 main.tsx 启动时 initModelChain 读入 store，这里只订阅）。
   * 仅决定「推理链路 tab」显隐 —— **不再决定要不要 follow**（P0 之后消息流也吃这条流）。
   */
  const chainEnabled = useModelChainEnabled()
  /** 当前视图（开关关闭时恒按「对话」渲染）。 */
  const [view, setView] = useState<'chat' | 'chain'>('chat')
  /**
   * 会话流水：follow 该会话的 DSH 事件流，增量投影出**消息列表 + 调用链 +流式尾帧**。
   *
   * ⚠️ 会话必须是 `chatOpen` 给的那一个：这条映射是员工维度的锚点（存档、任务投递、审计都对它），
   * 让 hook 自己 createSession 会绕开映射。未拿到 sessionId 时传 null —— hook 停在 idle，不建流。
   */
  const chat = useChatSession(chatSession?.sessionId ?? null, {
    // 发送前把暂存附件上传成 DSH content part（上传要用真实会话 id，由 hook 在提交时注入）
    attachmentParts: (sid) => attachments.serialize(sid),
    // 提交成功后清空暂存桶；失败则保留，用户可直接重试
    onAttachmentsConsumed: () => attachments.clear(),
  })
  /** 消息多选实例（ChatHistory 的必填协作对象；壳里由聊天页持有，这里由本面板持有）。 */
  const selection = useMessageSelection(chat.messages)

  /** 切到「推理链路」时补一次历史链（loadChain 内部幂等：只把 snapshot records 构建一次）。 */
  useEffect(() => {
    if (view === 'chain' && chainEnabled) chat.loadChain()
  }, [view, chainEnabled, chat.loadChain])

  // 挂载即开会话：chatOpen 幂等（复用可继续会话 / 新建）。冷恢复 = 复用即继续。
  useEffect(() => {
    let alive = true
    setChatError(null)
    setChatSession(null)
    setDraft('')
    rpc.chatOpen(employeeId)
      .then((session) => { if (alive) setChatSession(session) })
      .catch((err) => { if (alive) setChatError(err instanceof Error ? err.message : String(err)) })
    return () => { alive = false }
  }, [employeeId, rpc])

  /** 会话打开中：既没结果也没报错（此时 ChatHistory 显示骨架 / 输入框禁用）。 */
  const opening = chatSession === null && chatError === null
  /** 输入框可否发送：会话已 open，且正文或附件至少一个非空。 */
  const hasPayload = draft.trim() !== '' || attachments.items.length > 0

  /**
   * 发送一条消息（可带附件）。
   *
   * 附件分两类，与壳 Chat 页完全同款：
   *  - **工作区文件引用**（`hostPath`）：宿主机上本来就有，**不上传**，由 composeFileRefs
   *    把路径原样拼成 `@路径` 加在正文前，模型自己用 read 去读；
   *  - **本地文件**（拖拽 / 「+」选择 / 粘贴）：此刻才上传（会话 id 已就绪）→ receiptId，
   *    作为 `file` 片与正文片一起进 content 数组。
   *
   * 先清输入框（乐观），`submit` 返回 false = 未受理（排队被取消 / 文本为空）→ 把正文放回输入框。
   * 附件不清：`onAttachmentsConsumed` 只在 DSH 受理成功后触发，失败的附件仍留在暂存桶里可直接重发。
   */
  const sendMessage = async () => {
    if (chatSession === null) return
    const text = draft
    const body = composeFileRefs(attachments.fileRefs(), text.trim())
    if (body.trim() === '' && attachments.items.length === 0) return
    setDraft('')
    const accepted = await chat.submit(body)
    if (!accepted) setDraft(text)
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
      {/* 模型调用链入口（受「设置 · 通用 · 模型调用链」开关控制显隐；与新建任务聊天窗口
          同款两档 tab、同款文案）。开关关闭时整块不渲染，页面回到纯对话。 */}
      {chainEnabled && (
        <div className={styles.chatTabs}>
          <button
            type="button"
            className={view === 'chat' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setView('chat')}
          >
            对话
          </button>
          <button
            type="button"
            className={view === 'chain' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setView('chain')}
          >
            推理链路
          </button>
        </div>
      )}
      {chainEnabled && view === 'chain' ? (
        /* ChainLog 自带滚动（.chain 是 flex:1 + overflow-y:auto），这里给它一个
           高度确定的 flex 容器，否则面板会被内容撑开、不滚动。 */
        <div className={styles.chatChainWrap}>
          <ChainLog chain={chat.chain} />
        </div>
      ) : (
        /* 消息流：ChatHistory 自带「加载更早消息」/ 错误重试 / 空态 / 贴底 / 虚拟列表，
           这里只需把 hook 的状态面透传过去。 */
        <div className={styles.chatHistoryWrap}>
          <Suspense fallback={<div className={styles.chatEmptyHint}>正在载入对话组件…</div>}>
            <ChatHistory
              // 会话切换 = 重挂载 = 重新走「打开 → 定位到底」（与壳 Chat 页同口径）
              key={chatSession?.sessionId ?? 'opening'}
              messages={chat.messages}
              chain={chat.chain}
              events={chat.events}
              streaming={chat.streaming}
              working={chat.working}
              stopped={chat.stopped}
              hardStopped={chat.hardStopped}
              onLoadChain={() => chat.loadChain()}
              sessionId={chat.sessionId}
              status={opening ? 'loading' : chat.status}
              error={chatError ?? chat.error}
              retryableText={chat.retryableText}
              hasMore={chat.hasMore}
              loadingMore={chat.loadingMore}
              onLoadMore={() => { void chat.loadMore() }}
              onRetryOpen={() => chat.retryOpen()}
              onRetryLastMessage={() => { void chat.retryLastMessage() }}
              selection={selection}
            />
          </Suspense>
        </div>
      )}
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
            {/* 右侧竖排圆钮：上回形针（= 上传文件）、下发送（品牌渐变实心圆，与壳同尺寸）。
                员工正在跑一轮时，发送位换成「停止」（session/cancel 中断当前尝试）。 */}
            <div className={styles.chatSideActions}>
              <button
                type="button"
                className={styles.chatPlusRound}
                disabled={chatSession === null}
                aria-label="上传文件"
                title="上传文件或图片（也可把文件直接拖到窗口里）"
                onClick={() => fileInputRef.current?.click()}
              >
                {ICONS['paperclip']}
              </button>
              {chat.working ? (
                <button
                  type="button"
                  className={styles.chatSendRound}
                  aria-label="停止"
                  title="停止本轮（叫停员工的当前执行）"
                  onClick={() => chat.cancel()}
                >
                  {ICONS['stop']}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.chatSendRound}
                  disabled={chatSession === null || !hasPayload}
                  aria-label="发送"
                  title="发送"
                  onClick={() => void sendMessage()}
                >
                  {ICONS['send']}
                </button>
              )}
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

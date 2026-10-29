/**
 * ChatComposer —— 聊天输入盒（与壳 Chat 页同款盒型：--bg 底 + 18px 圆角圆钮）。
 *
 * 三处共用：单聊 ChatPanel / 群聊 TeamChat / 会议室 MeetingRoom。
 * 左侧 textarea（Enter 发送、Shift+Enter 换行、粘贴文件可接管），右侧竖排圆钮
 * （可选回形针上传；busy 且传了 onStop 时发送钮换「停止」）。
 * 能力全由 props 决定：不传 onPickFiles 就没有回形针，不传 onStop 就没有停止钮。
 *
 * 发送可行性（canSend）由外层通过 sendDisabled 全权控制——组件不猜业务规则
 * （比如「有附件无正文也可发」只有单聊知道）。
 */
import { useRef, type ReactNode } from 'react'
import { ICONS } from '@dasep-ai/component'
import styles from './employees.module.scss'

export interface ChatComposerProps {
  value: string
  onChange: (v: string) => void
  /** Enter / 圆钮触发；组件不判空文本，能否发送由 sendDisabled 表达。 */
  onSend: () => void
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
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    value, onChange, onSend, placeholder, disabled, sendDisabled,
    busy, onStop, onPickFiles, onPasteFiles, attachmentsSlot,
  } = props
  const fileInputRef = useRef<HTMLInputElement>(null)
  const canSend = disabled !== true && sendDisabled !== true

  return (
    <div className={styles.chatComposerWrap}>
      {attachmentsSlot}
      <div className={styles.chatComposer}>
        <div className={styles.chatInputArea}>
          <textarea
            className={styles.chatInput}
            value={value}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? [])
              if (files.length > 0 && onPasteFiles?.(files) === true) e.preventDefault()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (canSend) onSend()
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
                onClick={onSend}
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

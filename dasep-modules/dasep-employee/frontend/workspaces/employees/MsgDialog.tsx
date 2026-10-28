/**
 * 发消息对话框（S12 员工间消息：mailbox 转发路由）—— 从 Employees.tsx 拆出的独立组件。
 * 以员工 A 名义发给员工 B，经 mailbox 转发（enqueue 落盘 → 投递收件员工会话 →
 * markDelivered；失败留队列恢复重投）。发送人默认第一个其他 active 员工。
 */
import { useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function MsgDialog({ toId, employees, rpc, onClose }: {
  /** 目标员工 id。 */
  toId: string
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onClose: () => void
}) {
  // 发送人（以谁的名义）：默认第一个其他 active 员工
  const [msgFrom, setMsgFrom] = useState(
    () => employees.find((e) => e.id !== toId && e.status === 'active')?.id ?? '',
  )
  const [msgText, setMsgText] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)

  const send = async () => {
    if (msgFrom === '' || msgText.trim() === '' || busy) return
    setBusy(true)
    setResult(null)
    try {
      const out = await rpc.mailboxSend(msgFrom, toId, msgText.trim())
      setResult(
        out.delivered
          ? `已送达（${out.messageId.slice(0, 12)}…）`
          : '已入队（收件会话暂不可达，恢复循环将重投）',
      )
    } catch (err) {
      setResult(`发送失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="发消息给员工">
        <div className={styles.dialogTitle}>
          发消息 · {employees.find((e) => e.id === toId)?.name ?? toId}
        </div>
        <label className={styles.dialogLabel}>
          发送人（以谁的名义）
          <select
            className={styles.dialogInput}
            value={msgFrom}
            onChange={(e) => setMsgFrom(e.target.value)}
          >
            {employees
              .filter((e) => e.id !== toId && e.status === 'active')
              .map((e) => (
                <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
              ))}
          </select>
        </label>
        <label className={styles.dialogLabel}>
          消息内容
          <textarea
            className={styles.dialogInput}
            rows={4}
            value={msgText}
            placeholder="经 mailbox 转发，收件员工会话将收到 [同事消息·发送人] 前缀的消息"
            onChange={(e) => setMsgText(e.target.value)}
          />
        </label>
        {result !== null && <div className={result.startsWith('发送失败') ? styles.chatError : styles.chatSent}>{result}</div>}
        <div className={styles.dialogActions}>
          <button className={styles.chatRebuild} type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className={styles.chatSend}
            type="button"
            disabled={busy || msgFrom === '' || msgText.trim() === ''}
            onClick={() => void send()}
          >
            发送
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 重命名对话框（自动化创建弹层风格）—— 从 Employees.tsx 拆出的独立组件。
 * employeeUpsert 合并更新：只传 id + name，其余字段保留（团队/员工共用命名空间，删除后不复用）。
 * 保存成功后回调 onSaved（父级 reload 并关闭）。
 */
import { useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function RenameDialog({ emp, rpc, onClose, onSaved }: {
  emp: EmployeeDetail
  rpc: EmployeeRpc
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(emp.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** 保存重命名（employeeUpsert 合并更新：只传 id + name，其余字段保留）。 */
  const save = async () => {
    if (busy) return
    const next = name.trim()
    if (next === '') return
    setBusy(true)
    setError(null)
    try {
      await rpc.employeeUpsert({ id: emp.id, name: next })
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="重命名数字员工">
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>重命名 · {emp.name}</span>
          <button
            type="button"
            className={styles.dlgClose}
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <label className={styles.dialogLabel}>
          新名称（团队/员工共用命名空间，删除后不复用）
          <input
            className={styles.dialogInput}
            value={name}
            placeholder="如：线下推广专员"
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void save() }}
          />
        </label>
        {error !== null && <div className={styles.chatError}>{error}</div>}
        <div className={styles.dialogActions}>
          <button className={styles.btnGhost} type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className={styles.btnPrimary}
            type="button"
            disabled={busy || name.trim() === ''}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

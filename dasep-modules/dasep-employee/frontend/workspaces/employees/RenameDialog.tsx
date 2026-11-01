/**
 * 重命名对话框（自动化创建弹层风格）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 2026-10-30 扩展：员工 / 群聊**共用同一弹窗形态**（群聊「…」菜单与群聊聊天页的编辑笔
 * 都走这里）—— 传 `emp` 改员工名（employeeUpsert 合并更新，只传 id + name）；
 * 传 `team` 改群聊名（teamUpsert 带 id + name + 现 Lead，**必须回传 Lead**：
 * 服务端口径是不传 Lead = 置空）。保存成功后回调 onSaved（父级 reload 并关闭）。
 */
import { useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function RenameDialog({ emp, team, rpc, onClose, onSaved }: {
  /** 员工重命名目标（与 team 二选一）。 */
  emp?: EmployeeDetail | null
  /** 群聊重命名目标（与 emp 二选一）。 */
  team?: TeamDetail | null
  rpc: EmployeeRpc
  onClose: () => void
  onSaved: () => void
}) {
  const targetName = emp?.name ?? team?.name ?? ''
  const [name, setName] = useState(targetName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** 保存重命名：员工走 employeeUpsert 合并更新；群聊走 teamUpsert（回传现 Lead 防置空）。 */
  const save = async () => {
    if (busy) return
    const next = name.trim()
    if (next === '') return
    setBusy(true)
    setError(null)
    try {
      if (team != null) {
        await rpc.teamUpsert({ id: team.id, name: next, leadEmployeeId: team.leadEmployeeId ?? null })
      } else if (emp != null) {
        await rpc.employeeUpsert({ id: emp.id, name: next })
      }
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="重命名">
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>重命名 · {targetName}</span>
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
          新名称（群聊/员工共用命名空间，删除后不复用）
          <input
            className={styles.dialogInput}
            value={name}
            placeholder={emp != null ? '如：线下推广专员' : '如：市场群聊'}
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

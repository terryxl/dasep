/**
 * S25 员工 IM 绑定弹窗（微信/QQ 私聊 → 员工；绑定关系落 dasep_im_binding）
 * —— 从 Employees.tsx 拆出的独立组件：弹窗壳 + ImBindingPanel（员工目标）。
 */
import type { EmployeeRpc } from './shared'
import { ImBindingPanel } from './ImBindingPanel'
import styles from './employees.module.scss'

export default function ImBindingDialog({ employeeId, employeeName, rpc, onClose }: {
  employeeId: string
  employeeName: string
  rpc: EmployeeRpc
  onClose: () => void
}) {
  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="IM 绑定">
        <div className={styles.dialogTitle}>
          IM 绑定 · {employeeName}
          <span
            className={styles.action}
            role="button"
            tabIndex={0}
            aria-label="关闭"
            onClick={onClose}
            onKeyDown={(e) => { if (e.key === 'Enter') onClose() }}
          >
            ✕
          </span>
        </div>
        <ImBindingPanel rpc={rpc} targetKind="employee" targetId={employeeId} targetName={employeeName} />
      </div>
    </div>
  )
}

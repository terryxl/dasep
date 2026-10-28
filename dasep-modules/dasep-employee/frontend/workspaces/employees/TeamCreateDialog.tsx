/**
 * 新建团队对话框（S9：name + lead + S24 配额）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 表单本体在 TeamCreateForm（与右侧独立页 TeamCreatePanel 共用同一份实现），
 * 本组件只负责弹窗外壳（遮罩 + 标题 + 定位）。创建成功后回调 onCreated。
 */
import TeamCreateForm from './TeamCreateForm'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreateDialog({ employees, rpc, onClose, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onClose: () => void
  onCreated: () => void
}) {
  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="新建团队">
        <div className={styles.dialogTitle}>新建团队</div>
        <TeamCreateForm
          employees={employees}
          rpc={rpc}
          onCancel={onClose}
          onCreated={onCreated}
        />
      </div>
    </div>
  )
}

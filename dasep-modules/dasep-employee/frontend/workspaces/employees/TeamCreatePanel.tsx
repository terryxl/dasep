/**
 * 创建团队（右侧区域独立页；任务 tab「创建团队」入口打开）。
 *
 * 表单本体在 TeamCreateForm（字段/校验/提交的唯一实现），本组件只负责页面外壳
 * （不弹窗、无关闭按钮——切换视图走左栏入口）；创建成功后父级 reload 并收起右侧区域。
 */
import TeamCreateForm from './TeamCreateForm'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreatePanel({ employees, rpc, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onCreated: () => void
}) {
  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">👥</span>
        <span className={styles.chatTitle}>创建团队</span>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          团队是员工的协作单元：建好后可在群里派单、开会议室、挂任务板（名字创建后不复用）
        </span>
      </div>
      <div className={styles.pageForm}>
        {/* 不传 onCancel：本页不渲染「取消」按钮（无 × 也无遮罩，切换视图走左栏入口） */}
        <TeamCreateForm
          employees={employees}
          rpc={rpc}
          onCreated={onCreated}
        />
      </div>
    </aside>
  )
}

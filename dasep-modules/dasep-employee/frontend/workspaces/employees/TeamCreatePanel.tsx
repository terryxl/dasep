/**
 * 创建团队（右侧区域独立页；任务 tab「创建团队」入口打开）。
 *
 * 字段与提交复用 TeamCreateForm 导出的 useTeamCreate + TeamCreateFields（与弹窗版同源，
 * 不会漂移）；本组件只负责页面外壳：**保存按钮放在头部标题行右侧**（.headAction，
 * 与「新建数字员工」页完全同款），无底部按钮行、无关闭按钮（切换视图走左栏入口）。
 */
import { TeamCreateFields, useTeamCreate } from './TeamCreateForm'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreatePanel({ employees, rpc, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onCreated: () => void
}) {
  const state = useTeamCreate(rpc, onCreated, employees)

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">👥</span>
        <span className={styles.chatTitle}>创建团队</span>
        <button
          className={styles.headAction}
          type="button"
          disabled={!state.canSubmit}
          onClick={() => void state.submit()}
        >
          保存
        </button>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          团队是员工的协作单元：建好后可在群里派单、开会议室、挂任务板（名字创建后不复用）
        </span>
      </div>
      <div className={styles.pageForm}>
        <TeamCreateFields state={state} employees={employees} />
        {state.error !== null && <div className={styles.chatError}>{state.error}</div>}
      </div>
    </aside>
  )
}

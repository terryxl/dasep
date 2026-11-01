/**
 * 创建/编辑团队（右侧区域独立页；任务 tab「创建团队」入口打开，团队「…→编辑」复用本页预填）。
 *
 * 字段与提交复用 TeamCreateForm 导出的 useTeamCreate + TeamCreateFields（与弹窗版同源，
 * 不会漂移）；本组件只负责页面外壳：**保存按钮放在头部标题行右侧**（.headAction，
 * 与「新建数字员工」页完全同款），无底部按钮行、无关闭按钮（切换视图走左栏入口）。
 */
import { TeamCreateFields, useTeamCreate } from './TeamCreateForm'
import { AVATAR_CHOICES, avatarById } from './market/employeeAvatars'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreatePanel({ employees, rpc, editTeam, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** 编辑模式的目标团队（null / 不传 = 新建；预填名称/成员/Lead/工作空间/配额）。 */
  editTeam?: TeamDetail | null
  onCreated: () => void
}) {
  const state = useTeamCreate(rpc, onCreated, employees, editTeam ?? null)

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <span
          className={[styles.chatAvatar, styles.chatAvatarRound].join(' ')}
          style={{ background: (avatarById(state.teamAvatar) ?? AVATAR_CHOICES[0]!).bg, color: 'var(--on-accent)' }}
          aria-hidden="true"
        >
          {(avatarById(state.teamAvatar) ?? AVATAR_CHOICES[0]!).icon}
        </span>
        <span className={styles.chatTitle}>{editTeam != null ? `编辑群聊 · ${editTeam.name}` : '创建群聊'}</span>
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
          {editTeam != null
            ? '修改后保存即生效；团队成员清单按选中结果全量更新'
            : '团队是员工的协作单元：建好后可在群里派单、开会议室、挂任务板（名字创建后不复用）'}
        </span>
      </div>
      <div className={styles.pageForm}>
        <TeamCreateFields state={state} employees={employees} />
        {state.error !== null && <div className={styles.chatError}>{state.error}</div>}
      </div>
    </aside>
  )
}

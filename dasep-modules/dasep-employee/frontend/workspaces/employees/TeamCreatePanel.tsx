/**
 * 创建/编辑团队（右侧区域独立页；任务 tab「创建团队」入口打开，团队「…→编辑」复用本页预填）。
 *
 * 字段与提交复用 TeamCreateForm 导出的 useTeamCreate + TeamCreateFields（与弹窗版同源，
 * 不会漂移）；本组件只负责页面外壳。
 *
 * 2026-11-01（用户口径：所有新建页统一成「创建职责」那套）：
 *   头部 = 标题 + **右上角「保存」**；主体 = pageForm 里一张**满宽** pubCard 卡片
 *   （pubCardWide），字段用 pubField/pubInput；底部不再有按钮。
 * 2026-11-09：头部补「← 返回」—— 创建/编辑群聊可能来自左栏、群聊窗口、任务板等多处，
 *   返回目标由父级的视图快照决定，不写死回某个列表。
 */
import { TeamCreateFields, useTeamCreate } from './TeamCreateForm'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreatePanel({ employees, rpc, editTeam, onCreated, onBack }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** 编辑模式的目标团队（null / 不传 = 新建；预填名称/成员/Lead/工作空间/配额）。 */
  editTeam?: TeamDetail | null
  /** 创建/编辑成功回调（带回落库的 TeamDetail，父级负责跳转 / 留在当前页）。 */
  onCreated: (team: TeamDetail) => void
  /** 「← 返回」：父级恢复进本页之前的视图。 */
  onBack: () => void
}) {
  const state = useTeamCreate(rpc, onCreated, employees, editTeam ?? null)

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
        <span className={styles.pubHeadTitle}>
          {editTeam != null ? `编辑群聊 · ${editTeam.name}` : '创建群聊'}
        </span>
        <button
          type="button"
          className={styles.headAction}
          disabled={!state.canSubmit}
          onClick={() => void state.submit()}
        >
          {state.busy ? '保存中…' : '保存'}
        </button>
      </div>

      <div className={styles.pageForm}>
        <div className={[styles.pubCard, styles.pubCardWide].join(' ')}>
          {/* 一句口径说明（原 chatSession 提示行，挪到表单里跟职责页的 dlgNote 同位） */}
          <div className={styles.dlgNote}>
            {editTeam != null
              ? '修改后保存即生效；团队成员清单按选中结果全量更新。'
              : '团队是员工的协作单元：建好后可在群里派单、开会议室、挂任务板（名字创建后不复用）。'}
          </div>

          <TeamCreateFields state={state} employees={employees} />

          {state.error !== null && <div className={styles.chatError}>{state.error}</div>}
        </div>
      </div>
    </aside>
  )
}

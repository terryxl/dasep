/**
 * 任务板（右侧区域独立视图；任务 tab「任务板」入口打开）—— 从群聊页里独立出来的直达页。
 *
 * 直接内嵌**同一个 TaskBoard**（S14/S15/S16：任务列表 + 新建 + 认领/释放/完成 + 目标规划
 * + 派发 + 进度记录），差别只在：团队选择提到页面顶部，不用先打开群聊页再展开群管理。
 *
 * 自持状态只有「当前团队」；任务态全在 TaskBoard 内部（teamId 变化即重载）。
 */
import { useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import TaskBoard from './TaskBoard'
import styles from './employees.module.scss'

export default function TaskBoardPanel({ teams, employees, rpc, onOpenTaskChat }: {
  teams: TeamDetail[]
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** S37：从任务行打开「每任务独立会话」。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
}) {
  const [teamId, setTeamId] = useState<string>(teams[0]?.id ?? '')
  // .pagePanel：内容区宽度 80% 居中 + 底部留 50px（与其它独立页同一版式）
  const panelCls = [styles.chatPanel, styles.pagePanel].join(' ')

  return (
    <aside className={panelCls}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">📌</span>
        <span className={styles.chatTitle}>任务板</span>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          团队任务：目标规划 → 子任务 DAG → 派发 → 认领 / 进度 / 完成
        </span>
      </div>
      <div className={styles.auditFilters}>
        <label className={styles.dialogLabel}>
          团队
          <select
            className={styles.dialogInput}
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
          >
            <option value="">选择团队…</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </label>
      </div>
      {teamId === '' ? (
        <div className={styles.chatHint}>请先在上方选一个团队——任务板以团队为单位。</div>
      ) : (
        <div className={styles.teamBody}>
          <TaskBoard teamId={teamId} employees={employees} rpc={rpc} onOpenTaskChat={onOpenTaskChat} />
        </div>
      )}
    </aside>
  )
}

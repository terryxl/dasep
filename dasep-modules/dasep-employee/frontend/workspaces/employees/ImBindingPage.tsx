/**
 * IM 绑定（右侧区域独立视图；任务 tab「IM绑定」入口打开）—— 从群聊页/员工弹窗里独立出来的直达页。
 *
 * 与 TeamPanel「群管理 · IM 绑定」、ImBindingDialog 用的是**同一个 ImBindingPanel**，
 * 差别只在：绑定目标（团队 / 员工）提到页面顶部选，不必先打开某个群聊页或员工弹窗。
 *
 * 语义（对齐 backend employee/imBindings · imBind · imUnbind）：
 *   - 团队维度：QQ 群 channel_id → 团队（群聊绑定）；
 *   - 员工维度：微信私聊 from_user_id → 员工（私聊绑定）。
 */
import { useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { ImBindingPanel } from './ImBindingPanel'
import styles from './employees.module.scss'

type TargetKind = 'team' | 'employee'

export default function ImBindingPage({ teams, employees, rpc }: {
  teams: TeamDetail[]
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
}) {
  const [kind, setKind] = useState<TargetKind>('team')
  const [targetId, setTargetId] = useState<string>(teams[0]?.id ?? '')

  /** 当前维度下的候选目标（切换维度时选择框跟着换数据源，故清空选中）。 */
  const options =
    kind === 'team'
      ? teams.map((t) => ({ id: t.id, name: t.name }))
      : employees.map((e) => ({ id: e.id, name: e.name }))
  const target = options.find((o) => o.id === targetId) ?? null

  const switchKind = (next: TargetKind) => {
    setKind(next)
    setTargetId(next === 'team' ? (teams[0]?.id ?? '') : (employees[0]?.id ?? ''))
  }

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['link']}</span>
        <span className={styles.chatTitle}>IM 绑定</span>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>
          外部会话键 → 团队 / 员工的路由绑定；解绑后外部消息回到「无绑定引导文案」
        </span>
      </div>
      <div className={styles.auditFilters}>
        <label className={styles.dialogLabel}>
          维度
          <select
            className={styles.dialogInput}
            value={kind}
            onChange={(e) => switchKind(e.target.value as TargetKind)}
          >
            <option value="team">团队（QQ 群）</option>
            <option value="employee">员工（微信私聊）</option>
          </select>
        </label>
        <label className={styles.dialogLabel}>
          {kind === 'team' ? '团队' : '员工'}
          <select
            className={styles.dialogInput}
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
          >
            <option value="">选择{kind === 'team' ? '团队' : '员工'}…</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>{o.name}（{o.id}）</option>
            ))}
          </select>
        </label>
      </div>
      {targetId === '' || target === null ? (
        <div className={styles.chatHint}>请先在上方选一个{kind === 'team' ? '团队' : '员工'}。</div>
      ) : (
        <div className={styles.teamBody}>
          <ImBindingPanel
            rpc={rpc}
            targetKind={kind}
            targetId={target.id}
            targetName={target.name}
          />
        </div>
      )}
    </aside>
  )
}

/**
 * 任务板（右侧区域独立视图；任务 tab「任务板」入口打开）—— 从群聊页里独立出来的直达页。
 *
 * 页面结构：头部（标题 + 右上角「发布任务」）→ 团队选择 → 两个 tab
 *   - 进行中任务：pending（待认领）+ in_progress（进行中），含规划 / 新建 / 认领派发操作；
 *   - 历史任务：completed（已完成）归档台账，只读。
 *
 * 「发布任务」与**聊天窗口 @指派**同一条链路（S26 用户拍板规则的后端实现见
 * employee-rpc.ts teamChatSend）：create（owner=被指派人）→ claim（指派即认领）
 * → dispatchTask（mailbox 投喂进员工会话，from 默认团队 Lead）。
 * 区别只在入口：聊天里靠 @员工名 逐个指派，这里是表单里选一个指派人；
 * 选「待认领」则只落板不投喂（等价于聊天里不 @ 任何人时消息投喂 Lead 分析之前的状态）。
 *
 * tab 数据切换不重新拉库：TaskBoard 一次全量拉回，两个 tab 各自前端过滤；
 * 发布成功后 refreshKey 自增 → TaskBoard 重载。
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
  /** 当前 tab：进行中 / 历史。 */
  const [tab, setTab] = useState<'active' | 'history'>('active')
  /** 发布任务表单开合 + 表单态 + 提交反馈。 */
  const [pubOpen, setPubOpen] = useState(false)
  const [pubTitle, setPubTitle] = useState('')
  const [pubAssignee, setPubAssignee] = useState('')
  const [pubBusy, setPubBusy] = useState(false)
  const [pubNotice, setPubNotice] = useState<string | null>(null)
  /** 发布成功 → 自增，驱动 TaskBoard 重载任务列表。 */
  const [refreshKey, setRefreshKey] = useState(0)
  // .pagePanel：内容区宽度 80% 居中 + 底部留 50px（与其它独立页同一版式）
  const panelCls = [styles.chatPanel, styles.pagePanel].join(' ')

  /** 员工 id → 名字（发布反馈里显示）。 */
  const employeeName = (id: string): string =>
    employees.find((e) => e.id === id)?.name ?? id

  /**
   * 发布任务：create → claim → dispatch（与聊天窗口 @指派完全一致的三步）。
   * 指派了员工 = 指派即认领 + 投喂进其会话；未指派 = 只落板待认领，不投喂。
   * 任何一步失败：前面已成功的步骤保留（任务已在板上），错误原样呈现。
   */
  const publishTask = async () => {
    if (pubBusy || teamId === '' || pubTitle.trim() === '') return
    setPubBusy(true)
    setPubNotice(null)
    try {
      const task = await rpc.taskCreate({
        teamId,
        title: pubTitle.trim(),
        ownerId: pubAssignee === '' ? null : pubAssignee,
      })
      if (pubAssignee !== '') {
        await rpc.taskClaim(task.id, task.revision, pubAssignee)
        const res = await rpc.taskDispatch(task.id, pubAssignee)
        setPubNotice(res.delivered
          ? `已发布并派发给「${employeeName(pubAssignee)}」（其会话已收到）`
          : `已发布并派发给「${employeeName(pubAssignee)}」（暂未在线，已排队待投）`)
      } else {
        setPubNotice('已发布到任务板（待认领）')
      }
      setPubTitle('')
      setPubAssignee('')
      setPubOpen(false)
      setRefreshKey((k) => k + 1)
    } catch (err) {
      setPubNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setPubBusy(false)
    }
  }

  return (
    <aside className={panelCls}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">📌</span>
        <span className={styles.chatTitle}>任务板</span>
        {/* 右上角：发布任务（与聊天 @指派同链路；未选团队时禁用） */}
        <div className={styles.headActions}>
          <button
            type="button"
            className={styles.ssnBtn}
            disabled={teamId === ''}
            title={teamId === '' ? '先选择团队' : '发布一条任务并派发给员工（与聊天窗口 @指派同链路）'}
            onClick={() => { setPubOpen((v) => !v); setPubNotice(null) }}
          >
            {pubOpen ? '收起' : '发布任务'}
          </button>
        </div>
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
        <>
          {/* 两个 tab：进行中任务 / 历史任务（与单聊「对话 / 推理链路」同一套样式） */}
          <div className={styles.chatTabs}>
            <button
              type="button"
              className={tab === 'active' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
              onClick={() => setTab('active')}
            >
              进行中任务
            </button>
            <button
              type="button"
              className={tab === 'history' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
              onClick={() => setTab('history')}
            >
              历史任务
            </button>
          </div>
          {/* 发布任务表单（与聊天 @指派同链路：create → claim → dispatch） */}
          {pubOpen && (
            <div className={styles.teamAdd}>
              <input
                className={styles.teamAddInput}
                value={pubTitle}
                placeholder="任务描述（做什么、交付什么；对应聊天里 @ 时的消息原文）"
                onChange={(e) => setPubTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void publishTask()
                  }
                }}
              />
              <select className={styles.teamAddSelect} value={pubAssignee} onChange={(e) => setPubAssignee(e.target.value)}>
                <option value="">待认领（不指派）</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.name}</option>
                ))}
              </select>
              <button
                className={styles.chatSend}
                type="button"
                disabled={pubBusy || pubTitle.trim() === ''}
                onClick={() => void publishTask()}
              >
                {pubBusy ? '发布中…' : '发布'}
              </button>
            </div>
          )}
          {pubNotice !== null && <div className={pubNotice.includes('已发布') ? styles.chatHint : styles.chatError}>{pubNotice}</div>}
          <div className={styles.teamBody}>
            <TaskBoard
              teamId={teamId}
              employees={employees}
              rpc={rpc}
              onOpenTaskChat={onOpenTaskChat}
              statusFilter={tab}
              refreshKey={refreshKey}
            />
          </div>
        </>
      )}
    </aside>
  )
}

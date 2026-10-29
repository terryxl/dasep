/**
 * 团队任务板（S14/S15/S16）—— 从 Employees.tsx 拆出的独立组件，由 TeamPanel 内嵌。
 *
 * 任务列表 + 新建 + 认领/释放/完成/删除 + 目标规划（TaskRouter → 串行子任务 DAG）+
 * 派发 + 进度记录（CAS 操作失败提示陈旧 revision 需刷新）。
 * 自持全部任务态；teamId 变化即重载；写操作成功后自刷新任务列表。
 */
import { useEffect, useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { employeeAvatarOf } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** 任务行负责人头像：与侧栏员工行 / 聊天窗口头部**同一口径**（自选 avatar → 模板映射 → 默认人形）。 */
function TaskOwnerAvatar({ employee }: { employee: EmployeeDetail | undefined }) {
  const avatar = employeeAvatarOf(employee)
  return (
    <span
      className={avatar.bg ? `${styles.taskAvatar} ${styles.taskAvatarSolid}` : styles.taskAvatar}
      style={avatar.bg ? { background: avatar.bg } : undefined}
      title={employee === undefined ? '未分配负责人' : employee.name}
      aria-hidden="true"
    >
      {avatar.icon}
    </span>
  )
}

export default function TaskBoard({ teamId, employees, rpc, onOpenTaskChat, statusFilter = 'active', refreshKey = 0 }: {
  teamId: string
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** S37：从任务行打开「每任务独立会话」（与单聊主线隔离）。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
  /**
   * 列表过滤：'active' = 进行中任务（pending 待认领 + in_progress 进行中）；
   * 'history' = 历史任务（completed 已完成）。任务列表一次全量拉回，前端按 tab 过滤。
   * 历史 tab 不显示「规划任务 / 新建」表单（历史是只读台账）。
   */
  statusFilter?: 'active' | 'history'
  /** 外部数据变更信号（如「发布任务」成功）→ 自增触发重载。 */
  refreshKey?: number
}) {
  const [tasks, setTasks] = useState<TeamTaskWire[] | null>(null)
  const [taskBusy, setTaskBusy] = useState(false)
  const [taskError, setTaskError] = useState<string | null>(null)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskOwner, setTaskOwner] = useState('')
  const [claimFor, setClaimFor] = useState<Record<string, string>>({})
  // S15b：任务派发（主动指派给员工，from 默认团队 Lead）
  const [dispatchFor, setDispatchFor] = useState<Record<string, string>>({})
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null)
  // S16：任务进度记录（in_progress 任务行内草稿）
  const [progressNote, setProgressNote] = useState<Record<string, string>>({})
  // S15 TaskRouter：目标 → 子任务 DAG 创建
  const [planGoal, setPlanGoal] = useState('')
  const [planAssign, setPlanAssign] = useState('')
  const [planBusy, setPlanBusy] = useState(false)
  const [planNotice, setPlanNotice] = useState<string | null>(null)

  /** 员工 id → 名字（任务 owner 显示）。 */
  const employeeName = (id: string): string =>
    employees.find((e) => e.id === id)?.name ?? id

  /** 加载任务板（CAS 操作成功后重载，陈旧 revision 由 backend 报错提示刷新）。 */
  const loadTasks = async () => {
    setTasks(null)
    setTaskError(null)
    try {
      setTasks(await rpc.taskList(teamId))
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
      setTasks([])
    }
  }

  // 切换团队 / 外部 refreshKey 变化（发布任务等）→ 加载该团队任务板。
  useEffect(() => {
    void loadTasks()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamId, rpc, refreshKey])

  /**
   * 当前 tab 可见任务：active = pending + in_progress；history = completed。
   * 全量列表一次拉回，前端过滤（量级小，不值得后端加过滤参数）。
   */
  const visibleTasks = (tasks ?? []).filter((t) =>
    statusFilter === 'history' ? t.status === 'completed' : t.status !== 'completed',
  )

  /** 任务操作包装：成功后重载任务板（CAS 陈旧 revision 错误直接呈现给用户）。 */
  const actTask = async (fn: () => Promise<unknown>) => {
    if (taskBusy) return
    setTaskBusy(true)
    setTaskError(null)
    try {
      await fn()
      await loadTasks()
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  const createTask = async () => {
    if (taskBusy || taskTitle.trim() === '') return
    setTaskBusy(true)
    setTaskError(null)
    try {
      await rpc.taskCreate({
        teamId,
        title: taskTitle.trim(),
        ownerId: taskOwner === '' ? null : taskOwner,
      })
      setTaskTitle('')
      setTaskOwner('')
      await loadTasks()
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  /** S15：目标文本 → 解析 → 串行子任务 DAG（taskPlan；AI 级拆解归 S17 端到端）。 */
  const planTasks = async () => {
    if (planBusy || planGoal.trim() === '') return
    setPlanBusy(true)
    setPlanNotice(null)
    try {
      const res = await rpc.taskPlan(teamId, planGoal.trim(), planAssign === '' ? null : planAssign)
      setPlanGoal('')
      setPlanAssign('')
      setPlanNotice(`已生成 ${res.planCount} 个子任务（串行依赖）`)
      await loadTasks()
    } catch (err) {
      setPlanNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setPlanBusy(false)
    }
  }

  /** S15b：任务派发给指定员工（mailbox kind='task' 进其会话；from 默认团队 Lead）。 */
  const dispatchTask = async (taskId: string, toEmployeeId: string) => {
    if (taskBusy) return
    setTaskBusy(true)
    setTaskError(null)
    setDispatchNotice(null)
    try {
      const res = await rpc.taskDispatch(taskId, toEmployeeId)
      setDispatchNotice(res.delivered ? `已派发（${toEmployeeId} 会话已收到）` : '已排队，恢复循环将重投')
      setDispatchFor((prev) => ({ ...prev, [taskId]: '' }))
    } catch (err) {
      setTaskError(err instanceof Error ? err.message : String(err))
    } finally {
      setTaskBusy(false)
    }
  }

  return (
    <>
      <div className={styles.teamSectionTitle}>
        {statusFilter === 'history' ? '历史任务' : '进行中任务'}（{tasks === null ? '…' : visibleTasks.length}）
      </div>
      {taskError !== null && <div className={styles.chatError}>{taskError}</div>}
      {/* S15：从目标生成任务（解析 → 串行子任务 DAG）—— 历史 tab 不显示创建入口 */}
      {statusFilter === 'active' && (
      <div className={styles.teamAdd}>
        <input
          className={styles.teamAddInput}
          value={planGoal}
          placeholder="目标（如：1. 准备物料\n2. 预约门店\n3. 现场推广）"
          onChange={(e) => setPlanGoal(e.target.value)}
        />
        <select className={styles.teamAddSelect} value={planAssign} onChange={(e) => setPlanAssign(e.target.value)}>
          <option value="">全部待认领</option>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>{e.name}</option>
          ))}
        </select>
        <button className={styles.chatSend} type="button" disabled={planBusy || planGoal.trim() === ''} onClick={() => void planTasks()}>
          规划任务
        </button>
      </div>
      )}
      {statusFilter === 'active' && planNotice !== null && <div className={styles.chatHint}>{planNotice}</div>}
      {dispatchNotice !== null && <div className={styles.chatHint}>{dispatchNotice}</div>}
      {tasks !== null && visibleTasks.length === 0 && (
        <div className={styles.chatHint}>
          {statusFilter === 'history' ? '暂无历史任务（已完成的任务会归档到这里）。' : '暂无任务，新建或从目标规划后员工可认领执行。'}
        </div>
      )}
      <ul className={styles.teamMembers}>
        {visibleTasks.map((t) => (
          <li key={t.id} className={styles.teamMember}>
            {/* 负责人头像（任务 tab 也走员工头像，未分配显示默认人形） */}
            <TaskOwnerAvatar employee={t.ownerId === null ? undefined : employees.find((e) => e.id === t.ownerId)} />
            <span className={styles.teamMemberName}>
              {t.title}
              <span
                className={
                  t.status === 'pending' ? styles.badgeDisabled : t.status === 'in_progress' ? styles.badgeActive : styles.badgeTaskDone
                }
              >
                {t.status === 'pending' ? '待认领' : t.status === 'in_progress' ? '进行中' : '已完成'}
              </span>
            </span>
            <span className={styles.teamMemberRole}>
              {t.ownerId !== null ? `负责：${employeeName(t.ownerId)}` : '未分配'}
              {t.checkpoint !== null ? ` · 进度：${t.checkpoint.note}` : ''}
              {t.lastError !== null ? ` · 失败：${t.lastError}（重试 ${t.retryCount}）` : t.retryCount > 0 ? ` · 曾失败 ${t.retryCount} 次` : ''}
              {t.blockedBy.length > 0 ? ` · 依赖 ${t.blockedBy.length}` : ''}
              {' · rev '}
              {t.revision}
            </span>
            {/* S37：打开「每任务独立会话」（与单聊主线隔离）。仅任务有负责人（已认领/派发）时可用。 */}
            {t.ownerId !== null && onOpenTaskChat !== undefined && (
              <button
                className={styles.chatSend}
                type="button"
                title={`与「${employeeName(t.ownerId)}」就该任务对话（独立会话，不占单聊主线）`}
                onClick={() => onOpenTaskChat(t.ownerId!, t.id)}
              >
                对话
              </button>
            )}
            {t.status === 'in_progress' && (
              <>
                <input
                  className={styles.teamAddInput}
                  value={progressNote[t.id] ?? ''}
                  placeholder="记录进度（断点续跑）"
                  onChange={(e) => setProgressNote((prev) => ({ ...prev, [t.id]: e.target.value }))}
                />
                <button
                  className={styles.chatSend}
                  type="button"
                  disabled={taskBusy || (progressNote[t.id] ?? '').trim() === ''}
                  onClick={() =>
                    void actTask(() =>
                      rpc.taskProgress(t.id, t.revision, {
                        checkpoint: { note: progressNote[t.id]!.trim(), at: Date.now() },
                      }),
                    )
                  }
                >
                  记录
                </button>
              </>
            )}
            {t.status === 'pending' && (
              <>
                <select
                  className={styles.teamAddSelect}
                  value={claimFor[t.id] ?? ''}
                  onChange={(e) => setClaimFor((prev) => ({ ...prev, [t.id]: e.target.value }))}
                >
                  <option value="">认领给…</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>{e.name}</option>
                  ))}
                </select>
                <button
                  className={styles.chatSend}
                  type="button"
                  disabled={taskBusy || (claimFor[t.id] ?? '') === ''}
                  onClick={() => void actTask(() => rpc.taskClaim(t.id, t.revision, claimFor[t.id]!))}
                >
                  认领
                </button>
                <select
                  className={styles.teamAddSelect}
                  value={dispatchFor[t.id] ?? ''}
                  onChange={(e) => setDispatchFor((prev) => ({ ...prev, [t.id]: e.target.value }))}
                >
                  <option value="">派发给…</option>
                  {employees.map((e) => (
                    <option key={e.id} value={e.id}>{e.name}</option>
                  ))}
                </select>
                <button
                  className={styles.chatSend}
                  type="button"
                  disabled={taskBusy || (dispatchFor[t.id] ?? '') === ''}
                  onClick={() => void dispatchTask(t.id, dispatchFor[t.id]!)}
                >
                  派发
                </button>
              </>
            )}
            {t.status === 'in_progress' && (
              <>
                <button className={styles.chatSend} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskComplete(t.id, t.revision))}>
                  完成
                </button>
                <button className={styles.teamRemoveMember} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskRelease(t.id, t.revision))}>
                  释放
                </button>
              </>
            )}
            <button className={styles.teamRemoveMember} type="button" disabled={taskBusy} onClick={() => void actTask(() => rpc.taskRemove(t.id))}>
              删除
            </button>
          </li>
        ))}
      </ul>
      {statusFilter === 'active' && (
      <div className={styles.teamAdd}>
        <input
          className={styles.teamAddInput}
          value={taskTitle}
          placeholder="新任务标题"
          onChange={(e) => setTaskTitle(e.target.value)}
        />
        <select className={styles.teamAddSelect} value={taskOwner} onChange={(e) => setTaskOwner(e.target.value)}>
          <option value="">不指定 owner（待认领）</option>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>{e.name}</option>
          ))}
        </select>
        <button
          className={styles.chatSend}
          type="button"
          disabled={taskBusy || taskTitle.trim() === ''}
          onClick={() => void createTask()}
        >
          新建
        </button>
      </div>
      )}
    </>
  )
}

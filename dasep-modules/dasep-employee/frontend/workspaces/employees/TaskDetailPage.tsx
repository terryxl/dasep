/**
 * 任务查看页（2026-10-30 改版）—— **完全独立**的页面组件：
 * 只拿 taskId（+ 头部展示用 taskTitle），自己拉数据：
 *   teamList / employeeList / 全团队 taskList → 定位目标任务，子任务沿 blockedBy 链归组；
 * 自带 aside 容器；由 Employees.tsx 顶层切换挂载（不再嵌在任务板面板里）。
 *
 * 上半：基本信息（名称/状态/负责人/团队/描述全文/起止时间/进度/失败/依赖）+ 操作区
 *       （认领/派发/完成/释放/叫停/重开会话/对话/产物 —— 列表上收走的管理动作都在这）。
 * 下半：**任务轴** —— 主任务 + 各子任务逐条 lane，按时间升序展示执行过程：
 *       生命周期事件（发布/派发/认领/进度/完成/叫停，来自审计 task/*）
 *       + 审核事件（等待审批的挂起授权、已裁决的 approval/respond 及**审批人**）。
 */
import { useCallback, useEffect, useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import { groupTasks } from './TaskBoard'
import type { EmployeeApprovalWire, TeamTaskWire, TaskTimelineResultWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

function fmtDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 审计动作 → 时间轴文案。 */
function eventLabel(a: { action: string; detailJson: string | null }): { label: string; detail: string } {
  let d: Record<string, unknown> = {}
  try {
    d = a.detailJson === null ? {} : (JSON.parse(a.detailJson) as Record<string, unknown>)
  } catch {
    /* 非法 detailJson → 空对象 */
  }
  switch (a.action) {
    case 'task/create': return { label: '发布任务', detail: typeof d.ownerId === 'string' ? '指定了负责人' : '落板待认领' }
    case 'task/claim': return { label: '认领（开工）', detail: '' }
    case 'task/dispatch': return { label: '派发', detail: '已投喂进员工会话' }
    case 'task/progress': return { label: typeof d.failed === 'string' ? '记录失败' : '记录进度', detail: typeof d.failed === 'string' ? String(d.failed) : (typeof d.checkpoint === 'string' && d.checkpoint !== '' ? String(d.checkpoint) : '') }
    case 'task/complete': return { label: '完成', detail: '' }
    case 'task/release': return { label: '释放（回到待认领）', detail: '' }
    case 'task/cancel': return { label: '叫停', detail: typeof d.reason === 'string' ? String(d.reason) : '' }
    case 'task/update': return { label: '更新任务', detail: `rev ${String(d.revision ?? '')}` }
    case 'approval/respond': return { label: typeof d.allow === 'boolean' && d.allow ? '审核：允许' : '审核：拒绝', detail: '' }
    default: return { label: a.action, detail: '' }
  }
}

export default function TaskDetailPage({ taskId, taskTitle, rpc, onBack, onOpenTaskChat, onOpenArtifacts }: {
  /** 目标主任务 id。 */
  taskId: string
  /** 头部展示用（列表点进来时带上；数据加载后以最新 title 为准）。 */
  taskTitle: string
  rpc: EmployeeRpc
  onBack: () => void
  onOpenTaskChat: (employeeId: string, taskId: string) => void
  onOpenArtifacts: (taskId: string, taskTitle: string) => void
}) {
  const [task, setTask] = useState<TeamTaskWire | null>(null)
  const [subTasks, setSubTasks] = useState<TeamTaskWire[]>([])
  const [teams, setTeams] = useState<TeamDetail[]>([])
  const [employees, setEmployees] = useState<EmployeeDetail[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [lanes, setLanes] = useState<TaskTimelineResultWire[] | null>(null)
  const [asks, setAsks] = useState<EmployeeApprovalWire[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [claimFor, setClaimFor] = useState('')
  const [dispatchFor, setDispatchFor] = useState('')
  const [progressNote, setProgressNote] = useState('')

  /** 任务本体 + 子任务 + 团队/员工名册（全自取；写操作后整体重拉保持最新）。 */
  const loadTaskBundle = useCallback(async () => {
    try {
      const [teamList, empList] = await Promise.all([rpc.teamList(), rpc.employeeList()])
      const all = await Promise.all(
        teamList.map((t) => rpc.taskList(t.id).catch(() => [] as TeamTaskWire[])),
      )
      const flat = all.flat()
      const found = flat.find((t) => t.id === taskId) ?? null
      setTeams(teamList)
      setEmployees(empList)
      setTask(found)
      if (found === null) {
        setSubTasks([])
        setLoadError('任务不存在或已被删除。')
      } else {
        const siblings = flat.filter((t) => t.teamId === found.teamId)
        setSubTasks(groupTasks(siblings).find((g) => g.task.id === found.id)?.children ?? [])
        setLoadError(null)
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, taskId])

  const loadLanes = useCallback(async () => {
    try {
      const ids = [taskId, ...subTasks.map((t) => t.id)]
      const all = await Promise.all(ids.map((id) => rpc.taskTimeline(id)))
      setLanes(all)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, taskId, subTasks])

  const loadAsks = useCallback(async () => {
    try {
      const ids = new Set([taskId, ...subTasks.map((c) => c.id)])
      const team = teams.find((t) => t.id === (task?.teamId ?? ''))
      if (team === undefined) return
      const all = await rpc.approvalPending({ teamId: team.id })
      setAsks(all.filter((a) => a.taskId !== null && ids.has(a.taskId)) as EmployeeApprovalWire[])
    } catch {
      /* 授权聚合不可用 → 不显示待审批条 */
    }
  }, [rpc, taskId, subTasks, teams, task])

  useEffect(() => {
    void loadTaskBundle()
  }, [loadTaskBundle])
  useEffect(() => {
    if (task === null) return
    void loadLanes()
    void loadAsks()
    const timer = setInterval(() => {
      void loadAsks()
    }, 5000)
    return () => clearInterval(timer)
  }, [task, loadLanes, loadAsks])

  const team = teams.find((t) => t.id === task?.teamId)
  const employeeName = (id: string): string => employees.find((e) => e.id === id)?.name ?? id

  /** 写操作包装：成功 → 重拉任务包 + 任务轴（CAS 陈旧 revision 错误原样呈现）。 */
  const act = async (fn: () => Promise<unknown>, okNotice?: string) => {
    if (busy || task === null) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await fn()
      if (okNotice !== undefined) setNotice(okNotice)
      await loadTaskBundle()
      await loadLanes()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const cancelTask = () => {
    if (task === null) return
    if (!window.confirm(`确定叫停「${task.title}」？任务会进终态（不可恢复），并打断负责人正在跑的一轮。`)) return
    void act(() => rpc.taskCancel(task.id, task.revision), '已叫停。')
  }

  const restartSession = () => {
    if (task === null || task.ownerId === null) return
    if (!window.confirm(`重开「${task.title}」的任务会话？\n\n旧的对话上下文会丢失（任务本身和已产出的文件不受影响）。`)) return
    void act(() => rpc.sessionRestart(task.ownerId!, 'task', task.id), '已重开任务会话（已补投任务上下文）。')
  }

  const decideAsk = async (item: EmployeeApprovalWire, allow: boolean) => {
    await act(async () => {
      const res = await rpc.approvalRespond(item.id, allow)
      if (!res.consumed) throw new Error(res.reason ?? '该请求已失效（可能已超时）')
      setNotice(`已${allow ? '允许' : '拒绝'}：${item.employeeName ?? '员工'} 的 ${item.toolName} 操作。`)
    })
    await loadAsks()
  }

  const remainText = (expiresAt: number): string => {
    const ms = expiresAt - Date.now()
    if (ms <= 0) return '即将超时'
    const min = Math.ceil(ms / 60_000)
    return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`
  }

  const statusText = (t: TeamTaskWire): string =>
    t.cancelledAt !== null ? '已叫停' : t.status === 'pending' ? '待认领' : t.status === 'in_progress' ? '进行中' : '已完成'
  const startAt = (t: TeamTaskWire): number => t.claimedAt ?? t.createdAt
  const endAt = (t: TeamTaskWire): number | null =>
    t.cancelledAt !== null ? t.cancelledAt : t.status === 'completed' ? t.updatedAt : null

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={`${styles.chatHead} ${styles.detailHead}`}>
        <button type="button" className={styles.detailBackBtn} onClick={onBack}>← 返回</button>
        <div className={styles.detailHeadText}>
          <span className={styles.detailHeadKicker}>任务详情</span>
          <span className={styles.detailHeadTitle}>{(task?.title ?? taskTitle) || '未命名任务'}</span>
        </div>
        {task !== null && (
          <div className={styles.headActions}>
            {task.ownerId !== null && (
              <button type="button" className={styles.ssnBtn} onClick={() => onOpenTaskChat(task.ownerId!, task.id)} title="打开该任务的独立会话">
                对话
              </button>
            )}
            <button type="button" className={styles.ssnBtn} onClick={() => onOpenArtifacts(task.id, task.title)} title="查看任务产物">
              产物
            </button>
          </div>
        )}
      </div>
      <div className={styles.detailScroll}>
        {loadError !== null && <div className={styles.chatError}>{loadError}</div>}
        {task !== null && (
          <>
            {/* ── 基本信息 ── */}
            <div className={styles.detailCard}>
              <div className={styles.detailTitleRow}>
                <span className={styles.detailTitle}>{task.title}</span>
                <span className={task.cancelledAt !== null || task.status === 'completed' ? styles.badgeTaskDone : task.status === 'pending' ? styles.badgeDisabled : styles.badgeActive}>
                  {statusText(task)}
                </span>
              </div>
              <div className={styles.detailGrid}>
                <span className={styles.detailKey}>负责人</span>
                <span>{task.ownerId !== null ? employeeName(task.ownerId) : (team?.leadName != null ? `${team.leadName}（调度者 Lead）` : '未指派')}</span>
                <span className={styles.detailKey}>所属团队</span>
                <span>{team?.name ?? task.teamId}</span>
                <span className={styles.detailKey}>开始时间</span>
                <span>{fmtDateTime(startAt(task))}</span>
                <span className={styles.detailKey}>结束时间</span>
                <span>{endAt(task) === null ? '—' : fmtDateTime(endAt(task)!)}</span>
                <span className={styles.detailKey}>任务描述</span>
                {/* 与其他字段同款样式；没有描述就留空，不显示占位横线（与审计页一致）。 */}
                <span>{task.description ?? ''}</span>
                {task.checkpoint !== null && (
                  <>
                    <span className={styles.detailKey}>最新进度</span>
                    <span>{task.checkpoint.note}（{fmtDateTime(task.checkpoint.at)}）</span>
                  </>
                )}
                {task.lastError !== null && (
                  <>
                    <span className={styles.detailKey}>最近失败</span>
                    <span>{task.lastError}（重试 {task.retryCount} 次）</span>
                  </>
                )}
                {task.blockedBy.length > 0 && (
                  <>
                    <span className={styles.detailKey}>依赖</span>
                    <span>{task.blockedBy.length} 项前置任务</span>
                  </>
                )}
                <span className={styles.detailKey}>子任务</span>
                <span>{subTasks.length === 0 ? '无' : `${subTasks.length} 个（串行推进）`}</span>
              </div>
              {notice !== null && <div className={styles.chatHint}>{notice}</div>}
              {error !== null && <div className={styles.chatError}>{error}</div>}

              {/* ── 操作区（列表上收走的管理动作都收在这里） ── */}
              <div className={styles.detailOps}>
                {task.status === 'pending' && (
                  <>
                    <select className={styles.teamAddSelect} value={claimFor} onChange={(e) => setClaimFor(e.target.value)}>
                      <option value="">认领给…</option>
                      {employees.map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                    <button type="button" className={styles.chatSend} disabled={busy || claimFor === ''} onClick={() => void act(() => rpc.taskClaim(task.id, task.revision, claimFor), '已认领。')}>
                      认领
                    </button>
                    <select className={styles.teamAddSelect} value={dispatchFor} onChange={(e) => setDispatchFor(e.target.value)}>
                      <option value="">派发给…</option>
                      {employees.map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                    <button type="button" className={styles.chatSend} disabled={busy || dispatchFor === ''} onClick={() => void act(() => rpc.taskDispatch(task.id, dispatchFor), '已派发。')}>
                      派发
                    </button>
                  </>
                )}
                {task.status === 'in_progress' && (
                  <>
                    <input
                      className={styles.teamAddInput}
                      value={progressNote}
                      placeholder="记录进度（断点续跑）"
                      onChange={(e) => setProgressNote(e.target.value)}
                    />
                    <button
                      type="button"
                      className={styles.chatSend}
                      disabled={busy || progressNote.trim() === ''}
                      onClick={() =>
                        void act(
                          () => rpc.taskProgress(task.id, task.revision, { checkpoint: { note: progressNote.trim(), at: Date.now() } }),
                          '已记录进度。',
                        ).then(() => setProgressNote(''))
                      }
                    >
                      记录
                    </button>
                    <button type="button" className={styles.chatSend} disabled={busy} onClick={() => void act(() => rpc.taskComplete(task.id, task.revision), '已标记完成。')}>
                      完成
                    </button>
                    <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={() => void act(() => rpc.taskRelease(task.id, task.revision), '已释放（回到待认领）。')}>
                      释放
                    </button>
                  </>
                )}
                {task.status !== 'completed' && (
                  <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={cancelTask}>
                    叫停
                  </button>
                )}
                {task.ownerId !== null && (
                  <button type="button" className={styles.teamRemoveMember} disabled={busy} title="按团队当前工作空间重建这条任务的会话（会丢对话上下文）" onClick={restartSession}>
                    重开会话
                  </button>
                )}
              </div>
            </div>

            {/* ── 任务轴：主任务 + 各子任务逐条 lane ── */}
            <div className={styles.detailSectionHead}>
              <span className={styles.detailSectionTitle}>任务轴</span>
              <span className={styles.detailSectionHint}>主任务与子任务按时间排序</span>
            </div>
            <div className={styles.timelineWrap}>
              {lanes === null && <div className={styles.boardState}>任务轴加载中…</div>}
              {lanes !== null && lanes.map((lane) => {
                const isMain = lane.task.id === task.id
                return (
                  <div
                    key={lane.task.id}
                    className={isMain ? `${styles.timelineLane} ${styles.timelineLaneMain}` : styles.timelineLane}
                  >
                    <div className={styles.timelineLaneHead}>
                      <span className={styles.timelineLaneTitle}>{isMain ? lane.task.title : `↳ ${lane.task.title}`}</span>
                      <span className={lane.task.cancelledAt !== null || lane.task.status === 'completed' ? styles.badgeTaskDone : lane.task.status === 'pending' ? styles.badgeDisabled : styles.badgeActive}>
                        {statusText(lane.task)}
                      </span>
                      <span className={styles.timelineLaneTime}>
                        {fmtDateTime(startAt(lane.task))} → {endAt(lane.task) === null ? '进行中' : fmtDateTime(endAt(lane.task)!)}
                      </span>
                    </div>
                    {/* 等待审批的授权（挂在中，谁看到谁处理） */}
                    {asks.filter((a) => a.taskId === lane.task.id).map((a) => (
                      <div key={a.id} className={styles.timelineEvent}>
                        <span className={styles.timelineTime}>待处理</span>
                        <span className={styles.timelineLabel}>⚠ 发起审核：{a.toolName}{a.escalation ? '（提权·高危）' : ''}</span>
                        <span className={styles.timelineDetail}>
                          {a.employeeName ?? '员工'} · 剩余 {remainText(a.expiresAt)} · {a.reason.length > 60 ? `${a.reason.slice(0, 60)}…` : a.reason}
                        </span>
                        <span className={styles.timelineOps}>
                          <button type="button" className={styles.chatSend} disabled={busy} onClick={() => void decideAsk(a, true)}>允许</button>
                          <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={() => void decideAsk(a, false)}>拒绝</button>
                        </span>
                      </div>
                    ))}
                    {lane.events.length === 0 && asks.every((a) => a.taskId !== lane.task.id) && (
                      <div className={styles.timelineEmpty}>暂无执行记录</div>
                    )}
                    {lane.events.map((ev, i) => {
                      const { label, detail } = eventLabel(ev)
                      const actor = ev.employeeId !== null ? employeeName(ev.employeeId) : ev.userId
                      return (
                        <div key={`${ev.id}-${i}`} className={styles.timelineEvent}>
                          <span className={styles.timelineTime}>{fmtDateTime(ev.created_at)}</span>
                          <span className={styles.timelineLabel}>{label}</span>
                          <span className={styles.timelineDetail}>
                            {[actor, detail].filter((s) => s !== '').join(' · ')}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </aside>
  )
}

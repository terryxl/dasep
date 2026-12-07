/**
 * 任务查看页（2026-10-30 改版）—— **完全独立**的页面组件：
 * 只拿 taskId（+ 头部展示用 taskTitle），自己拉数据：
 *   teamList / employeeList / 全群聊 taskList → 定位目标任务，子任务沿 blockedBy 链归组；
 * 自带 aside 容器；由 Employees.tsx 顶层切换挂载（不再嵌在任务板面板里）。
 *
 * 上半：基本信息（名称/状态/负责人/群聊/描述全文/起止时间/进度/失败/依赖）+ 操作区
 *       （认领/派发/完成/释放/叫停/重开会话/对话/产物 —— 列表上收走的管理动作都在这）。
 * 下半：**任务轴** —— 主任务 + 各子任务逐条 lane，按时间升序展示执行过程：
 *       生命周期事件（发布/派发/认领/进度/完成/叫停，来自审计 task/*）
 *       + 审核事件（等待审批的挂起授权、已裁决的 approval/respond 及**审批人**）。
 */
import { useCallback, useEffect, useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import { groupTasks } from './TaskBoard'
import { TASK_PHASE_LABEL, taskPhase, taskStatusTip } from './task-status'
import type { EmployeeApprovalWire, TeamTaskWire, TaskTimelineResultWire, TaskAttemptWire } from './services/employee.rpc'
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
    // ↓ 2026-11-01 补：三道闸（派发确认 / 求助答复 / 交付验收）+ 改派 + 答复即改。
    //   这几类此前在时间轴上直接显示原始 action 串 —— 而时间轴正是事后复盘「这条活卡在哪一步」的地方，
    //   一条 `task/ask` 摆在那儿，人根本不知道那是「员工在等人回话」。
    case 'task/ask': return { label: '发起求助（任务挂起）', detail: d.askedTo === 'lead' ? '问题已投给 Lead' : '联系不上 Lead，转为等真人答复' }
    case 'task/answer-tool': return { label: 'Lead 答复求助', detail: d.revised === true ? '并更新了任务要求' : '' }
    case 'task/ask-answer': return { label: '真人答复求助', detail: d.revised === true ? '并更新了任务要求' : '' }
    case 'task/dispatch-approve': return { label: '批准派发', detail: d.started === true ? '已开工' : '已放行（等前置任务完成）' }
    case 'task/dispatch-reject': return { label: '驳回草案', detail: typeof d.note === 'string' ? d.note : '' }
    case 'task/reassign': return { label: d.handoff === true ? '改派（交接）' : '改派', detail: d.handoff === true ? '已打断前负责人，工作目录里的改动保留' : '换了负责人（还没开工）' }
    case 'task/update-tool': return { label: 'Lead 改任务', detail: '' }
    case 'task/report-tool': return { label: typeof d.failed === 'string' ? '汇报失败' : '汇报进度', detail: typeof d.stage === 'string' ? `阶段：${d.stage}` : '' }
    case 'task/assign-tool': return { label: '派给成员', detail: typeof d.assignee === 'string' ? `负责人：${d.assignee}` : '' }
    case 'task/assign-lead': return { label: 'Lead 拆解并派发', detail: typeof d.mention === 'string' ? `@${d.mention}` : '' }
    case 'task/assign-chat': return { label: '聊天里指派', detail: typeof d.mention === 'string' ? `@${d.mention}` : '' }
    case 'task/plan': return { label: '按目标拆任务', detail: Array.isArray(d.created) ? `拆出 ${d.created.length} 条` : '' }
    case 'task/personal-create': return { label: '个人任务', detail: '' }
    case 'task/remove': return { label: '删除任务', detail: '' }
    case 'task/cancel-tool': return { label: '叫停（Lead）', detail: typeof d.reason === 'string' ? d.reason : '' }
    case 'task/sla-stale': return { label: '停滞告警', detail: typeof d.reason === 'string' ? String(d.reason) : '已提醒负责人' }
    case 'task/sla-overdue-release': return { label: '超时回收', detail: '退回待认领，等重新指派' }
    case 'task/owner-disabled-release': return { label: '负责人停用 → 自动回收', detail: '退回待认领，等重新指派' }
    case 'task/dead-letter': return { label: '转死信（需人工介入）', detail: typeof d.reason === 'string' ? String(d.reason) : '' }
    case 'task/retry-reopen': return { label: '自动重试', detail: typeof d.retryCount === 'number' ? `第 ${d.retryCount + 1} 次` : '' }
    case 'approval/decide-tool': return { label: d.allow === true ? 'Lead 裁决授权：允许' : 'Lead 裁决授权：拒绝', detail: typeof d.reason === 'string' ? d.reason : '' }
    case 'approval/timeout-reject': return { label: '授权超时（按拒绝）', detail: '30 分钟无响应视为拒绝' }
    default: return { label: a.action, detail: '' }
  }
}

/** 一次执行 → 结果/来源/时长文案（执行历史分组与任务轴共用）。 */
function attemptDesc(a: TaskAttemptWire): string {
  const kind =
    a.outcome === null
      ? '执行中'
      : a.outcome === 'ok'
        ? '完成'
        : a.outcome === 'stopped'
          ? '已叫停'
          : a.outcome === 'truncated'
            ? '输出被截断'
            : '失败'
  const src = a.source === 'retry' ? '自动重试' : a.source === 'redispatch' ? '重派' : '认领开工'
  const dur = a.endedAt === null ? '进行中' : `${Math.max(1, Math.round((a.endedAt - a.startedAt) / 60_000))} 分钟`
  return `${src} · ${a.employeeName ?? a.employeeId ?? '—'} · ${fmtDateTime(a.startedAt)} → ${a.endedAt === null ? '—' : fmtDateTime(a.endedAt)}（${dur}）· ${kind}${a.error !== null && a.error.trim() !== '' ? `：${a.error}` : ''}`
}

export default function TaskDetailPage({ taskId, taskTitle, rpc, onBack, onOpenTaskChat, onOpenArtifacts, onOpenRoutine }: {
  /** 目标主任务 id。 */
  taskId: string
  /** 头部展示用（列表点进来时带上；数据加载后以最新 title 为准）。 */
  taskTitle: string
  rpc: EmployeeRpc
  onBack: () => void
  onOpenTaskChat: (employeeId: string, taskId: string) => void
  onOpenArtifacts: (taskId: string, taskTitle: string) => void
  /** 「职责」→ 常驻职责列表页、按本任务负责人预筛。 */
  onOpenRoutine?: (employeeId: string) => void
}) {
  const [task, setTask] = useState<TeamTaskWire | null>(null)
  const [subTasks, setSubTasks] = useState<TeamTaskWire[]>([])
  /** 全量任务快照（用于把 sourceRefTaskIds 显示成标题，而不是裸 UUID）。 */
  const [allTasks, setAllTasks] = useState<TeamTaskWire[]>([])
  /** 协办子任务的原任务标题（原任务不在全集时 null）。 */
  const [parentTitle, setParentTitle] = useState<string | null>(null)
  const [teams, setTeams] = useState<TeamDetail[]>([])
  const [employees, setEmployees] = useState<EmployeeDetail[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [lanes, setLanes] = useState<TaskTimelineResultWire[] | null>(null)
  /**
   * 执行历史（2026-11-26 留痕，2026-11-30 分组）：按「任务 × 轮次」分组。
   * 父任务=汇总容器时真正跑的是子任务，平铺成一串「第 1 次 / 第 2 次」读不出哪条活跑了哪几轮。
   */
  const [attemptGroups, setAttemptGroups] = useState<{ taskId: string; taskTitle: string; attempts: TaskAttemptWire[] }[]>([])
  const [asks, setAsks] = useState<EmployeeApprovalWire[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [claimFor, setClaimFor] = useState('')
  const [dispatchFor, setDispatchFor] = useState('')
  /** 改派目标（`pending` 是换人；`in_progress` 是交接，会打断前负责人当前这一轮）。 */
  const [reassignFor, setReassignFor] = useState('')
  const [progressNote, setProgressNote] = useState('')
  /** 求助答复输入（等待答复时出现；答复会直投员工会话，所以要求非空）。 */
  const [answerText, setAnswerText] = useState('')
  /**
   * 「答复即改任务」：勾开后展开说明框，**预填当前说明**。
   *
   * 预填不是为了省事，是因为后端是「整段替换」：让人从空白框开始写，等于让他手抄一遍旧要求，
   * 抄漏的部分就静默消失了。预填后他做的是增删改，不是重写。
   */
  const [reviseOpen, setReviseOpen] = useState(false)
  const [revisedText, setRevisedText] = useState('')

  /** 任务本体 + 子任务 + 群聊/员工名册（全自取；写操作后整体重拉保持最新）。 */
  const loadTaskBundle = useCallback(async () => {
    try {
      const [teamList, empList] = await Promise.all([rpc.teamList(), rpc.employeeList()])
      const all = await Promise.all(
        teamList.map((t) => rpc.taskList(t.id).catch(() => [] as TeamTaskWire[])),
      )
      const flat = all.flat()
      const found = flat.find((t) => t.id === taskId) ?? null
      setAllTasks(flat)
      setTeams(teamList)
      setEmployees(empList)
      setTask(found)
      if (found === null) {
        setSubTasks([])
        setParentTitle(null)
        setLoadError('任务不存在或已被删除。')
      } else {
        const siblings = flat.filter((t) => t.teamId === found.teamId)
        setSubTasks(groupTasks(siblings).find((g) => g.task.id === found.id)?.children ?? [])
        const parent = found.parentTaskId !== null ? flat.find((t) => t.id === found.parentTaskId) : undefined
        setParentTitle(parent?.title ?? null)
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

  const loadAttempts = useCallback(async () => {
    try {
      // 子任务各自的执行历史也要看（父任务=汇总容器时，真正跑的是子任务）。
      // 按任务分组保留：一轮里 5 条子任务各跑一次，要能看出「哪条活跑了哪几轮」。
      const targets = [
        { id: taskId, title: task?.title ?? '本任务' },
        ...subTasks.map((t) => ({ id: t.id, title: t.title })),
      ]
      const all = await Promise.all(targets.map((t) => rpc.taskAttempts(t.id).catch(() => [] as TaskAttemptWire[])))
      setAttemptGroups(
        targets
          .map((t, i) => ({
            taskId: t.id,
            taskTitle: t.title,
            attempts: [...all[i]!].sort((a, b) => a.startedAt - b.startedAt),
          }))
          .filter((g) => g.attempts.length > 0),
      )
    } catch {
      /* 执行历史是增强信息：拉不到就不显示，不影响任务详情其余内容 */
    }
  }, [rpc, taskId, task?.title, subTasks])

  useEffect(() => {
    void loadTaskBundle()
  }, [loadTaskBundle])

  /**
   * 常驻职责负责人集合（2026-11-30）：详情页「职责」按钮只在负责人名下有职责时出现。
   * 职责挂在 employee_id 下、与任务无外键；只读全量拉一次，失败则按钮不出现。
   */
  const [routineOwnerIds, setRoutineOwnerIds] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    if (onOpenRoutine === undefined) return
    let alive = true
    void rpc
      .routineList()
      .then((list) => {
        if (alive) setRoutineOwnerIds(new Set(list.map((r) => r.employeeId).filter((id) => id !== '')))
      })
      .catch(() => {
        /* 增强信息：拉不到就不显示「职责」按钮，不影响详情页 */
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc])

  useEffect(() => {
    if (task === null) return
    void loadLanes()
    void loadAsks()
    void loadAttempts()
    const timer = setInterval(() => {
      void loadAsks()
    }, 5000)
    return () => clearInterval(timer)
  }, [task, loadLanes, loadAsks, loadAttempts])

  const team = teams.find((t) => t.id === task?.teamId)
  const employeeName = (id: string): string => employees.find((e) => e.id === id)?.name ?? id

  /** 写操作包装：成功 → 重拉任务包 + 任务轴（CAS 陈旧 revision 错误原样呈现）。 */
  /**
   * 统一动作包装：置忙 → 执行 → 重拉 → 复位。
   *
   * 返回是否成功 —— 失败时不 rethrow（错误进 `error` 条），所以调用方**不能**用 `.then` 当成功回调：
   * 那会让「保存失败」也把输入框清空，人写的那段字就没了（答复框尤其致命，写的是一整段指示）。
   */
  const act = async (fn: () => Promise<unknown>, okNotice?: string): Promise<boolean> => {
    if (busy || task === null) return false
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await fn()
      if (okNotice !== undefined) setNotice(okNotice)
      await loadTaskBundle()
      await loadLanes()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  const cancelTask = () => {
    if (task === null) return
    if (!window.confirm(`确定叫停「${task.title}」？任务会进终态（不可恢复），并打断负责人正在跑的一轮。`)) return
    void act(() => rpc.taskCancel(task.id, task.revision), '已叫停。')
  }

  /**
   * 改派（2026-11-01）：换负责人。
   *
   * 两档语义在确认文案里必须说清：`pending` 只是换人（他还没开工，代价为零）；
   * `in_progress` 是**交接** —— 后端会打断他当前这一轮，让接手的人继续。
   * 两句共用一个文案会让人以为「只是改个名字」，点完才发现手上的活被打断了。
   */
  const reassign = () => {
    if (task === null || reassignFor === '') return
    const target = employeeName(reassignFor)
    const from = task.ownerId === null ? '（当前无人认领）' : `（原负责人：${employeeName(task.ownerId)}）`
    const warn =
      task.status === 'in_progress'
        ? '\n\n他可能正在执行：改派会打断他当前这一轮，工作目录里已改的部分保留，由接手的人继续。'
        : ''
    if (!window.confirm(`把「${task.title}」改派给 ${target}${from}？${warn}`)) return
    void (async () => {
      if (busy) return
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const r = await rpc.taskReassign(task.id, task.revision, reassignFor, '真人')
        // 送达与否必须分开说：`notified=false` 时人以为对方已经知道了，
        // 而对方下一轮什么都没收到 —— 任务就这么停着。
        setNotice(
          r.notified
            ? `已改派给 ${target}${r.interrupted ? '，前负责人已停手' : ''}。`
            : `已改派给 ${target}，但消息没能送到他的会话 —— 去任务板或单聊补一句，别让他不知道。`,
        )
        setReassignFor('')
        await loadTaskBundle()
        await loadLanes()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    })()
  }

  const restartSession = () => {
    if (task === null || task.ownerId === null) return
    if (!window.confirm(`重开「${task.title}」的任务会话？\n\n旧的对话上下文会丢失（任务本身和已产出的文件不受影响）。`)) return
    void act(() => rpc.sessionRestart(task.ownerId!, 'task', task.id), '已重开任务会话（已补投任务上下文）。')
  }

  /** 验收通过：结算 + 解锁下游（后端 `afterAccept` 一份实现，与员工侧交付钩子同源）。 */
  const acceptReview = () => {
    if (task === null) return
    if (!window.confirm(`通过验收「${task.title}」？通过后任务结算，后继任务会自动开工。`)) return
    void act(() => rpc.taskReview(task.id, task.revision, 'accept'), '已通过验收。')
  }

  /** 打回：**必须写原因**（员工下一轮只看得见这句话，让他猜等于白跑一轮）。 */
  const rejectReview = () => {
    if (task === null) return
    const raw = window.prompt(`打回「${task.title}」——请写明原因（员工只会看到这句话）：`, '')
    if (raw === null) return
    const note = raw.trim()
    if (note === '') {
      window.alert('打回必须说明原因。')
      return
    }
    void act(() => rpc.taskReview(task.id, task.revision, 'reject', note), '已打回，原因已投到员工的任务会话。')
  }

  /**
   * 派发确认（2026-11-01）：批准 / 驳回草案。
   *
   * 详情页也必须给这两个按钮：任务是 `pending` 时原来看得到「认领 / 派发」，而草案根本认领不了
   * （后端 claim 有守卫）—— 只给一个点了会报错的按钮，等于让人自己撞墙。
   */
  const approveDispatch = () => {
    if (task === null) return
    if (!window.confirm(`确认派发「${task.title}」？确认后会立刻叫醒负责人开工。`)) return
    void act(() => rpc.taskDispatchReview(task.id, task.revision, 'approve'), '已确认派发。')
  }

  const rejectDispatch = () => {
    if (task === null) return
    const raw = window.prompt(`驳回「${task.title}」——请写明原因（Lead 只会看到这句话，据此改方案）：`, '')
    if (raw === null) return
    const note = raw.trim()
    if (note === '') {
      window.alert('驳回必须说明原因。')
      return
    }
    void act(() => rpc.taskDispatchReview(task.id, task.revision, 'reject', note), '已驳回，草案作废并已通知 Lead。')
  }

  /**
   * 答复求助（2026-11-01）：恢复任务 + 直投员工会话，等待那段会从任务计时里剔除。
   *
   * 这里用行内输入框而不是 `window.prompt`：答复通常是一段可执行的指示（要写清做什么、
   * 不要做什么），单行 prompt 输入长文本体验很差，人会把答案写短 —— 而员工只看得到这句。
   *
   * 「答复即改任务」：勾了「同时更新要求」就把新说明一起提交（后端整段替换，答复正文里会
   * 附上新版说明）。初衷是消灭「先答一句、回头再改任务」——回头那一步经常不发生。
   */
  const answerAsk = () => {
    if (task === null) return
    const text = answerText.trim()
    if (text === '') {
      window.alert('答复不能为空。')
      return
    }
    const revised = reviseOpen ? revisedText.trim() : ''
    if (reviseOpen && revised === '') {
      window.alert('你勾了「同时更新任务要求」，但说明是空的。真要清空说明请用编辑任务，别从这里提交。')
      return
    }
    const okMsg =
      revised === ''
        ? '已答复，答复已投到该员工的任务会话。'
        : '已答复，并已更新任务要求（员工收到的答复里附了新版说明，以它为准）。'
    void act(() => rpc.taskAnswerAsk(task.id, task.revision, text, revised === '' ? undefined : revised), okMsg).then((ok) => {
      // 失败不清输入框：他写的是一整段指示，重打一遍纯属惩罚认真的人。
      if (!ok) return
      setAnswerText('')
      setReviseOpen(false)
      setRevisedText('')
    })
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

  // 状态判定与看板同一口径（`task-status.ts`）：这里只做「phase → 本页样式类」的映射。
  const statusText = (t: TeamTaskWire): string => TASK_PHASE_LABEL[taskPhase(t)]
  const statusCls = (t: TeamTaskWire): string => {
    const phase = taskPhase(t)
    return phase === 'submitted'
      ? styles.badgeReview
      : phase === 'dispatch'
        ? styles.badgeDispatch
        : phase === 'waiting'
          ? styles.badgeWaiting
          : phase === 'completed'
            ? styles.badgeTaskDone
            : phase === 'in_progress' || phase === 'rework'
              ? styles.badgeActive
              : styles.badgeDisabled
  }
  const startAt = (t: TeamTaskWire): number => t.claimedAt ?? t.createdAt
  // 2026-11-07：stateChangedAt 才是「status 真的变化」那一刻；叫停兼容旧库仍用 cancelledAt。
  const endAt = (t: TeamTaskWire): number | null =>
    t.cancelledAt !== null
      ? t.cancelledAt
      : t.status === 'completed' || t.status === 'cancelled' || t.status === 'dead_letter'
        ? (t.stateChangedAt ?? t.updatedAt)
        : null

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
            {/* 常驻职责（2026-11-30）：负责人名下有职责才显示，点开按负责人预筛职责列表页 */}
            {onOpenRoutine !== undefined && task.ownerId !== null && routineOwnerIds.has(task.ownerId) && (
              <button
                type="button"
                className={styles.ssnBtn}
                title={`查看「${employees.find((e) => e.id === task.ownerId)?.name ?? task.ownerId}」的常驻职责（定时/事件自动开工）`}
                onClick={() => onOpenRoutine(task.ownerId!)}
              >
                职责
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
                <span className={statusCls(task)} title={taskStatusTip(task)}>
                  {statusText(task)}
                </span>
              </div>
              <div className={styles.detailGrid}>
                <span className={styles.detailKey}>负责人</span>
                <span>{task.ownerId !== null ? employeeName(task.ownerId) : ''}</span>
                <span className={styles.detailKey}>所属群聊</span>
                <span>{team?.name ?? task.teamId}</span>
                <span className={styles.detailKey}>开始时间</span>
                <span>{fmtDateTime(startAt(task))}</span>
                <span className={styles.detailKey}>结束时间</span>
                <span>{endAt(task) === null ? '—' : fmtDateTime(endAt(task)!)}</span>
                <span className={styles.detailKey}>任务描述</span>
                {/* 与其他字段同款样式；没有描述就留空，不显示占位横线（与审计页一致）。 */}
                <span>{task.description ?? ''}</span>
                {/* 交付小结（L7）：独立列，不再被下一次「记录进度」覆盖。
                    验收人要点头，看的就是这句话；结案后回溯「交了什么」也只有这里。 */}
                {task.resultSummary !== null && task.resultSummary.trim() !== '' && (
                  <>
                    <span className={styles.detailKey}>交付小结</span>
                    <span>{task.resultSummary}</span>
                  </>
                )}
                {/* 2026-12-03 材料溯源：群聊 # 引用的历史任务，不是执行依赖，单独一行可回溯。 */}
                {(task.sourceRefTaskIds?.length ?? 0) > 0 && (
                  <>
                    <span className={styles.detailKey}>来源材料</span>
                    <span>{task.sourceRefTaskIds!.map((id) => allTasks.find((t) => t.id === id)?.title ?? id.slice(0, 8)).join('、')}</span>
                  </>
                )}
                {task.checkpoint !== null && (
                  <>
                    <span className={styles.detailKey}>最新进度</span>
                    <span>{task.checkpoint.note}（{fmtDateTime(task.checkpoint.at)}）</span>
                  </>
                )}
                {/* 验收痕迹：交付时刻 / 打回原因。**打回原因必须显示给真人看** ——
                    它是员工下一轮的输入，人在这里能顺手确认「我说的到底清不清楚」。 */}
                {task.submittedAt !== null && (
                  <>
                    <span className={styles.detailKey}>交付</span>
                    <span>
                      {fmtDateTime(task.submittedAt)}
                      {task.reviewState === 'rejected' && task.reviewNote !== null ? `　打回原因：${task.reviewNote}` : ''}
                      {task.reviewState === 'accepted' && task.reviewedBy !== null ? `　验收人：${task.reviewedBy === 'system:timeout' ? '系统（超时自动通过）' : task.reviewedBy}` : ''}
                    </span>
                  </>
                )}
                {task.lastError !== null && (
                  <>
                    <span className={styles.detailKey}>最近失败</span>
                    <span>{task.lastError}（重试 {task.retryCount} 次）</span>
                  </>
                )}
                {/* 求助：把「他在等什么」原样抬到详情页最显眼的位置。
                    这条内容只存在于任务表（答复后清空），群聊里刷过去就找不回来了。 */}
                {task.askState === 'waiting' && (
                  <>
                    <span className={styles.detailKey}>等待答复</span>
                    <span>
                      {task.askQuestion ?? '（问题已丢失）'}
                      {task.askedAt !== null ? `（${fmtDateTime(task.askedAt)} 提出` : '（'}
                      {task.askedTo === 'human' ? '，等真人回答）' : '，等 Lead 回答）'}
                    </span>
                  </>
                )}
                {task.delegateKind === 'assist' && (
                  <>
                    <span className={styles.detailKey}>协办自</span>
                    <span>{parentTitle ?? '原任务'}</span>
                  </>
                )}
                {task.delegateKind === 'forward' && task.delegatedFromOwnerId !== null && (
                  <>
                    <span className={styles.detailKey}>转派</span>
                    <span>由 {employeeName(task.delegatedFromOwnerId)} 转交</span>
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
                {/* 执行次数（2026-12-05）：本任务 + 子任务合计；明细见下方「执行历史」。 */}
                <span className={styles.detailKey}>执行次数</span>
                <span>
                  {attemptGroups.length === 0
                    ? '暂无记录'
                    : `${attemptGroups.reduce((n, g) => n + g.attempts.length, 0)} 次（下方看逐次时间 / 结果 / 原因）`}
                </span>
              </div>
              {/* ── 执行历史（2026-11-26 留痕，2026-11-30 按任务分组）：答「哪条活跑了哪几轮」──
                  父任务=汇总容器时真正跑的是子任务，平铺成一串「第 1 次/第 2 次」看不出归属。 */}
              <div className={styles.detailTitleRow}>
                <span className={styles.detailTitle}>执行历史</span>
                <span className={styles.detailKey}>
                  {attemptGroups.length === 0
                    ? '暂无执行记录'
                    : `共 ${attemptGroups.reduce((n, g) => n + g.attempts.length, 0)} 次 · ${attemptGroups.length} 条任务`}
                </span>
              </div>
              {attemptGroups.length > 0 && (
                <div className={styles.attemptGroups}>
                  {attemptGroups.map((g) => (
                    <div key={g.taskId} className={styles.attemptGroup}>
                      <div className={styles.attemptGroupHead}>
                        {g.taskId === taskId ? '本任务' : '子任务'} · {g.taskTitle}
                        <span className={styles.attemptGroupCount}>{g.attempts.length} 轮</span>
                      </div>
                      <div className={styles.detailGrid}>
                        {g.attempts.flatMap((a) => [
                          <span key={`k-${g.taskId}-${a.attemptNo}-${a.startedAt}`} className={styles.detailKey}>第 {a.attemptNo} 轮</span>,
                          <span key={`v-${g.taskId}-${a.attemptNo}-${a.startedAt}`}>{attemptDesc(a)}</span>,
                        ])}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {notice !== null && <div className={styles.chatHint}>{notice}</div>}
              {error !== null && <div className={styles.chatError}>{error}</div>}

              {/* ── 操作区（列表上收走的管理动作都收在这里） ── */}
              <div className={styles.detailOps}>
                {task.status === 'pending' && task.dispatchState === 'proposed' && (
                  <>
                    <button type="button" className={styles.chatSend} disabled={busy} onClick={approveDispatch}>
                      批准派发
                    </button>
                    <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={rejectDispatch}>
                      驳回草案
                    </button>
                  </>
                )}
                {task.status === 'pending' && task.dispatchState !== 'proposed' && (
                  <>
                    <select className={styles.teamAddSelect} value={claimFor} onChange={(e) => setClaimFor(e.target.value)}>
                      <option value="">认领给…</option>
                      {employees.filter((e) => e.status === 'active').map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                    <button type="button" className={styles.chatSend} disabled={busy || claimFor === ''} onClick={() => void act(() => rpc.taskClaim(task.id, task.revision, claimFor), '已认领。')}>
                      认领
                    </button>
                    <select className={styles.teamAddSelect} value={dispatchFor} onChange={(e) => setDispatchFor(e.target.value)}>
                      <option value="">派发给…</option>
                      {employees.filter((e) => e.status === 'active').map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                    <button type="button" className={styles.chatSend} disabled={busy || dispatchFor === ''} onClick={() => void act(() => rpc.taskDispatch(task.id, dispatchFor), '已派发。')}>
                      派发
                    </button>
                  </>
                )}
                {/* 等待答复：员工已经在等人回话（SLA 已暂停）。这时候该给的是输入框，不是催促 —— 
                    他也想往下走，只是卡在一句话上。答复会直投任务会话。 */}
                {/* 改派：换负责人。pending 是「换人」（还没开工，代价为零；草案也允许 ——
                    批准前发现派错人，不必驳回重来）；in_progress 是**交接**（后端会打断他当前这一轮）。
                    待人只在**本团队**里选：跨团队的人接不了这条活（后端也会拒）。 */}
                {(task.status === 'pending' || (task.status === 'in_progress' && task.reviewState !== 'submitted')) && (
                  <>
                    <select className={styles.teamAddSelect} value={reassignFor} onChange={(e) => setReassignFor(e.target.value)}>
                      <option value="">改派给…</option>
                      {employees
                        .filter((e) => e.status === 'active' && e.id !== task.ownerId)
                        .filter(
                          (e) =>
                            team === undefined ||
                            team.leadEmployeeId === e.id ||
                            team.members.some((m) => m.memberType === 'employee' && m.employeeId === e.id),
                        )
                        .map((e) => (
                          <option key={e.id} value={e.id}>{e.name}</option>
                        ))}
                    </select>
                    <button
                      type="button"
                      className={styles.teamRemoveMember}
                      disabled={busy || reassignFor === ''}
                      title={task.status === 'in_progress' ? '会打断他当前这一轮，工作目录里的改动保留' : '他还没开工，直接换人'}
                      onClick={reassign}
                    >
                      {task.status === 'in_progress' ? '改派（会打断他）' : '改派'}
                    </button>
                  </>
                )}
                {task.status === 'in_progress' && task.askState === 'waiting' && (
                  <>
                    <input
                      className={styles.teamAddInput}
                      value={answerText}
                      placeholder="答复他（写成能直接照做的指示，他会照这句话做）"
                      onChange={(e) => setAnswerText(e.target.value)}
                    />
                    <button
                      type="button"
                      className={styles.chatSend}
                      disabled={busy || answerText.trim() === ''}
                      onClick={answerAsk}
                    >
                      答复
                    </button>
                    {/* 答复即改任务：员工卡住的常见原因是要求本身有问题（口径不明、范围画错）。
                        此前只能「答一句 + 回头再改任务」，而回头那一步经常不发生 —— 他按旧要求一路跑到验收。 */}
                    <label
                      className={styles.reviseToggle}
                      title="结论是「要求本身要改」时勾上：新说明随答复一起交给员工，任务板同步更新"
                    >
                      <input
                        type="checkbox"
                        checked={reviseOpen}
                        onChange={(e) => {
                          const on = e.target.checked
                          setReviseOpen(on)
                          // 展开时预填当前说明：后端是整段替换，给空白框等于让他手抄一遍旧要求，抄漏的就静默没了。
                          if (on) setRevisedText(task.description ?? '')
                        }}
                      />
                      同时更新任务要求
                    </label>
                    {reviseOpen && (
                      <textarea
                        className={styles.reviseArea}
                        rows={5}
                        value={revisedText}
                        placeholder="新的任务说明（整段替换原说明；在现有内容上增删改即可）"
                        onChange={(e) => setRevisedText(e.target.value)}
                      />
                    )}
                  </>
                )}
                {/* 待验收：员工已交付、等人点头。这时候「完成 / 释放」都不能给 ——
                    完成会绕开验收（后端 store 也加了守卫），释放等于把这一轮交付白扔。 */}
                {task.status === 'in_progress' && task.reviewState === 'submitted' && (
                  <>
                    <button type="button" className={styles.chatSend} disabled={busy} onClick={acceptReview}>
                      通过验收
                    </button>
                    <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={rejectReview}>
                      打回返工
                    </button>
                  </>
                )}
                {task.status === 'in_progress' && task.reviewState !== 'submitted' && (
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
                {task.status !== 'completed' && task.status !== 'cancelled' && task.status !== 'dead_letter' && task.cancelledAt === null && (
                  <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={cancelTask}>
                    叫停
                  </button>
                )}
                {task.ownerId !== null && (
                  <button type="button" className={styles.teamRemoveMember} disabled={busy} title="按群聊当前工作空间重建这条任务的会话（会丢对话上下文）" onClick={restartSession}>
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
                      <span className={statusCls(lane.task)}>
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

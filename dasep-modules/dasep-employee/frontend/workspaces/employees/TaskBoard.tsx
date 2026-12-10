/**
 * 任务板列表（2026-10-30 改版）—— 只负责「看」：
 *
 *   两级显示（主任务 / 子任务，子任务按 blockedBy 依赖链归到根主任务名下）
 *   **主任务默认折叠**，点标题前的 ▸ 展开子任务（▾ 收起）；
 *   分页默认 10 条/页（**模块内自研** TaskPager，不用通用组件包）；
 *   行内列：任务名称 / 负责人（没指派就留空，不拿调度者冒充）/ 描述（超长省略、悬浮看全文）
 *           / 开始时间 / 结束时间 / 状态 + 按钮（对话、查看、产物、审计、删除，共 5 个）。
 *
 * 列对齐实现（2026-10-30 拍板）：行用 **CSS Grid 固定列模板**（名称/负责人/描述/时间×2/状态/操作），
 * 表头与数据行共用同一套类与列模板 → 各行各列严格对齐（此前每行独立算列宽导致错位）；
 * 子任务缩进放在名称列**内部**，不挤占列宽。
 *
 * 「查看」主子任务都可进详情页；「对话」只有**主任务**显示：子任务不单独开会话；
 * 「产物 / 删除」主子任务都有。
 *
 * 取数与过滤（tab / 搜索 / 群聊·员工）在 TaskBoardPanel：一次拉全群聊任务，
 * 前端过滤后把**当前 tab 的平面任务列表**传进来，这里只做分组 + 折叠 + 分页 + 行操作。
 *
 * 「等待授权」区块保留在本组件（员工无 UI 会话的授权请求，真人是唯一处理入口，
 * 5s 轮询仅进行中 tab）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '@dasep-ai/component'
import type { EmployeeDetail, PurgePreview, TeamDetail } from '@domain/index'
import type { EmployeeApprovalWire, MailboxDeadLetterWire, RoutineWire, TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import TaskPager from './TaskPager'
import { TASK_PHASE_LABEL, taskPhase, taskStatusTip } from './task-status'
import styles from './employees.module.scss'

/**
 * 状态展示（badge 类名与文案）。判定走 `taskPhase`（唯一口径），这里只负责把它映射到本表的样式类。
 *
 * 为什么不在这里自己判 `reviewState`：看板 / 详情 / 侧栏 / 审计四处各判一次，必然改一处漏三处，
 * 同一条任务在四个地方说四种话（待验收显示成「进行中」就是那么来的）。
 */
export function statusOf(t: TeamTaskWire): { label: string; cls: string; tip: string } {
  const phase = taskPhase(t)
  const cls =
    phase === 'submitted'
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
  return { label: TASK_PHASE_LABEL[phase], cls, tip: taskStatusTip(t) }
}

/** 开始时间 = 认领开工时刻；没认领过回落创建时刻（发布即开始计时）。 */
export function startAt(t: TeamTaskWire): number {
  return t.claimedAt ?? t.createdAt
}

/** 结束时间 = 叫停时刻；自然完成的看 updatedAt；未结束 null。 */
export function endAt(t: TeamTaskWire): number | null {
  if (t.cancelledAt !== null) return t.cancelledAt
  // 2026-11-07：stateChangedAt 是「status 真的变化」那一刻，比 updatedAt 更准
  // （后者会被后续改标题/进度刷新）。叫停兼容旧库仍优先用 cancelledAt。
  return t.status === 'completed' || t.status === 'dead_letter' || t.status === 'cancelled'
    ? (t.stateChangedAt ?? t.updatedAt)
    : null
}

export function fmtDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 列表行的短时间格式（列宽有限）：去年份，完整时间放 title tip。 */
export function fmtTimeShort(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 两级分组（纯函数）：主任务 = blockedBy 为空；子任务沿 blockedBy 链一路追溯到
 * 可见列表里的根任务挂在其名下（串行 DAG：t2 blockedBy t1、t3 blockedBy t2 → 都挂 t1）。
 * 根不在当前可见集（如被 tab/搜索过滤掉）或成环 → 自成主任务，不丢行。
 */
export function groupTasks(tasks: readonly TeamTaskWire[]): { task: TeamTaskWire; children: TeamTaskWire[] }[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const roots: { task: TeamTaskWire; children: TeamTaskWire[] }[] = []
  const childrenOf = new Map<string, TeamTaskWire[]>()
  for (const t of tasks) {
    const seen = new Set<string>([t.id])
    let cur = t
    // 归属链：**parentTaskId 优先**（2026-11-26）—— 一次派多条的汇总容器用 parentTaskId 分组，
    // 子任务之间若有串行（blockedBy）也仍归到同一条父任务下，否则串行的第 2 条会挂到第 1 条
    // 名下，「展开父任务看全部子任务」就只看到一部分。没有父才沿 blockedBy 追溯（纯串行 DAG）。
    while (cur.blockedBy.length > 0 || cur.parentTaskId !== null) {
      const depId = cur.parentTaskId ?? cur.blockedBy[0]
      const parent = depId === undefined ? undefined : byId.get(depId)
      if (parent === undefined || seen.has(parent.id)) break
      seen.add(parent.id)
      cur = parent
    }
    if (cur.id === t.id) {
      roots.push({ task: t, children: [] })
    } else {
      const list = childrenOf.get(cur.id) ?? []
      list.push(t)
      childrenOf.set(cur.id, list)
    }
  }
  return roots.map((r) => ({ task: r.task, children: childrenOf.get(r.task.id) ?? [] }))
}

export default function TaskBoard({ tasks, loading, tab, deadLetters, onDeadLettersChanged, employees, teams, rpc, teamIds, onOpenTaskChat, onViewTask, onTaskArtifacts, onTaskAudit, onOpenRoutine, routines, onRoutinesChanged, onChanged }: {
  /** 当前 tab 已过滤的平面任务列表（分组/折叠/分页在本组件做）。 */
  tasks: TeamTaskWire[]
  loading: boolean
  /** 当前 tab：active 才轮询「等待授权」；review = 只看待验收（只读，不轮询旁路数据）；history 只读台账；dlq = 投递失败列表。 */
  tab: 'active' | 'dispatch' | 'ask' | 'review' | 'history' | 'dlq'
  /** 投递失败消息（死信）：由 TaskBoardPanel 统一加载，tab 角标与本列表共用同一份。 */
  deadLetters: MailboxDeadLetterWire[]
  /** 重投/归档后刷新死信列表（回调到 panel 的 loader）。 */
  onDeadLettersChanged: () => void
  employees: EmployeeDetail[]
  teams: TeamDetail[]
  rpc: EmployeeRpc
  /** 授权轮询范围（全部群聊 id；任务已不限定单群聊）。 */
  teamIds: string[]
  /** 主任务「对话」：打开该任务独立会话（owner 未指派时按钮不渲染）。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
  /** 主任务「查看」：跳转独立查看页（基本信息 + 任务轴）。 */
  onViewTask: (taskId: string, taskTitle: string) => void
  /** 「产物」：跳转独立产物页（主/子任务都有）。 */
  onTaskArtifacts: (taskId: string, taskTitle: string) => void
  /** 「审计」：跳转独立审计页（token 消耗 / 模型调用链 / 工具调用 / 权限审批；主/子任务都有）。 */
  onTaskAudit: (taskId: string, taskTitle: string) => void
  /** 「职责」：跳到常驻职责列表页、按任务负责人预筛。 */
  onOpenRoutine?: (employeeId: string) => void
  /** 全量常驻职责明细（按 employee_id 归属）：既用于「职责」按钮判定，也用于删除任务时按 id 连带删除。 */
  routines: RoutineWire[]
  /** 删除任务时连带删除职责成功后，通知列表页重载职责清单。 */
  onRoutinesChanged?: () => void
  /** 行内写操作（删除）成功后通知列表页重载任务列表。 */
  onChanged: () => void
}) {
  // ── 执行次数（2026-12-05）：一次批量 RPC 拿全页，任务板每行显示「执行 N 次」 ──
  // 次数是增强信息：拉不到就静默不显示徽章，绝不影响列表本身。
  const [attemptCounts, setAttemptCounts] = useState<Record<string, number>>({})
  const taskIdsKey = useMemo(() => tasks.map((t) => t.id).join('|'), [tasks])
  useEffect(() => {
    if (taskIdsKey === '') {
      setAttemptCounts({})
      return
    }
    let alive = true
    void rpc.taskAttemptCounts(taskIdsKey.split('|')).then(
      (counts) => { if (alive) setAttemptCounts(counts) },
      () => { /* 执行次数拉不到 → 不显示徽章 */ },
    )
    return () => { alive = false }
  }, [rpc, taskIdsKey])

  // ── 等待授权（员工无 UI 会话的授权请求；5s 轮询，仅进行中 tab） ──
  const [approvals, setApprovals] = useState<EmployeeApprovalWire[]>([])
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null)
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null)
  /** 待答复 tab 行内答复（2026-11-30）：填入即提交，不必跳详情页。key = taskId。 */
  const [askAnswers, setAskAnswers] = useState<Record<string, string>>({})
  const [askBusy, setAskBusy] = useState<string | null>(null)
  const [askNotice, setAskNotice] = useState<string | null>(null)

  const answerAskInline = async (t: TeamTaskWire): Promise<void> => {
    const answer = (askAnswers[t.id] ?? '').trim()
    if (answer === '') {
      setAskNotice('答复不能为空——员工在等问题，空话会让他继续卡住。')
      return
    }
    if (askBusy !== null) return
    setAskBusy(t.id)
    setAskNotice(null)
    try {
      const res = await rpc.taskAnswerAsk(t.id, t.revision, answer)
      setAskNotice(
        `已答复「${t.title}」${res.notified ? '，已送进员工会话' : '（消息未送达，请在任务会话里补一句）'}${res.revised ? '，并更新了任务要求' : ''}。`,
      )
      setAskAnswers((prev) => ({ ...prev, [t.id]: '' }))
      onChanged()
    } catch (err) {
      setAskNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setAskBusy(null)
    }
  }

  const loadApprovals = async () => {
    try {
      // P1-2：单次批量拉取（后端按 teamIds 合并去重），替代「按群聊数扇出」的 N 次调用。
      const all = await rpc.approvalPending({ teamIds }).catch(() => [] as readonly EmployeeApprovalWire[])
      setApprovals(all as EmployeeApprovalWire[])
    } catch {
      /* 授权区块降级为空（不影响任务列表） */
    }
  }

  useEffect(() => {
    if (tab !== 'active' || teamIds.length === 0) {
      setApprovals([])
      return
    }
    void loadApprovals()
    const timer = setInterval(() => {
      void loadApprovals()
    }, 5000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, teamIds.join('|')])

  const decideApproval = async (item: EmployeeApprovalWire, allow: boolean) => {
    if (approvalBusy !== null) return
    setApprovalBusy(item.id)
    setApprovalNotice(null)
    try {
      const res = await rpc.approvalRespond(item.id, allow)
      setApprovalNotice(
        res.consumed
          ? `已${allow ? '允许' : '拒绝'}：${item.employeeName ?? '员工'} 的 ${item.toolName} 操作${item.taskTitle != null ? `（任务「${item.taskTitle}」）` : ''}`
          : (res.reason ?? '该请求已失效（可能已超时），刷新后重试'),
      )
      await loadApprovals()
    } catch (err) {
      setApprovalNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setApprovalBusy(null)
    }
  }

  const remainText = (expiresAt: number | undefined, askedAt: number): string => {
    const deadline = expiresAt ?? askedAt + 120_000
    const ms = deadline - Date.now()
    if (ms <= 0) return '即将超时'
    const min = Math.ceil(ms / 60_000)
    if (min < 60) return `${min} 分钟`
    return `${Math.floor(min / 60)} 小时 ${min % 60} 分`
  }

  // ── F2 投递异常（死信）：2026-12-09 提升数据到 TaskBoardPanel，tab 角标与这里共用一份 ──
  // 语义：死信 ≠ 丢失，是「系统不再自动重投，等人判断」。两个动作：重投（回流 queued）、
  // 归档（dead_letter=2，保留正文作取证）。列表在「投递失败」tab 内渲染，默认逐条收起。
  /** 死信列表逐条展开状态（key = deadLetter id）。2026-12-09：dlq tab 内以列表展示，点「展开」才看详情与重投/归档。 */
  const [dlqExpanded, setDlqExpanded] = useState<string | null>(null)
  const [dlqBusy, setDlqBusy] = useState<string | null>(null)
  const [dlqNotice, setDlqNotice] = useState<string | null>(null)
  /** 「全部归档」死信前的二次确认（通用 ConfirmDialog）。 */
  const [confirmPurge, setConfirmPurge] = useState(false)
  /** 单条死信删除前的二次确认（真删、不可恢复；与「全部归档」的保留取证语义不同）。 */
  const [confirmDlqDelete, setConfirmDlqDelete] = useState<MailboxDeadLetterWire | null>(null)

  const mailBoxLabel = (mailbox: string): string => {
    if (mailbox.startsWith('team:')) {
      const id = mailbox.slice(5)
      return `群聊「${teams.find((t) => t.id === id)?.name ?? id.slice(0, 8)}」`
    }
    return employees.find((e) => e.id === mailbox)?.name ?? mailbox.slice(0, 8)
  }

  /** payload 是 JSON 字符串；按消息种类取正文/任务标题做预览，取不到才原样截断。 */
  const deadLetterPreview = (payload: string): string => {
    let text = payload
    try {
      const obj = JSON.parse(payload) as { text?: unknown; originalText?: unknown; taskTitle?: unknown }
      // kind='task' 的 payload 只有 taskId/taskTitle/digest，没有 text/originalText。
      // 不认它就整段 JSON 截断，看起来像一串乱码，真人会误以为「这也是个任务」。
      const inner = typeof obj.text === 'string' ? obj.text
        : typeof obj.originalText === 'string' ? obj.originalText
          : typeof obj.taskTitle === 'string' ? obj.taskTitle
            : ''
      if (inner !== '') text = inner
    } catch {
      /* 非 JSON：直接用原文 */
    }
    const flat = text.replace(/\s+/g, ' ').trim()
    return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat
  }

  const reviveDeadLetter = async (item: MailboxDeadLetterWire) => {
    if (dlqBusy !== null) return
    setDlqBusy(item.id)
    setDlqNotice(null)
    try {
      const res = await rpc.mailboxRevive(item.id)
      setDlqNotice(
        res.revived
          ? '已重新入队并触发投递，请到对应员工的任务会话查看。'
          : (res.reason ?? '这条消息状态已变，刷新后确认。'),
      )
      onDeadLettersChanged()
    } catch (err) {
      setDlqNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setDlqBusy(null)
    }
  }

  const purgeDeadLetters = async () => {
    if (dlqBusy !== null) return
    setDlqBusy('*')
    setDlqNotice(null)
    try {
      const res = await rpc.mailboxPurgeDead()
      setDlqNotice(`已归档 ${res.purged} 条。`)
      onDeadLettersChanged()
    } catch (err) {
      setDlqNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setDlqBusy(null)
    }
  }

  /** 单条删除死信（真删）：确认后调用，成功才刷新列表并收起该条详情。 */
  const deleteDeadLetter = async (item: MailboxDeadLetterWire) => {
    if (dlqBusy !== null) return
    setDlqBusy(item.id)
    setDlqNotice(null)
    try {
      const res = await rpc.mailboxDeleteDead(item.id)
      setDlqNotice(res.deleted ? '已删除该条投递失败消息。' : '这条消息已不在死信列表（可能已被重投/归档），刷新后确认。')
      setDlqExpanded((v) => (v === item.id ? null : v))
      onDeadLettersChanged()
    } catch (err) {
      setDlqNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setDlqBusy(null)
    }
  }

  // ── 删除（唯一留在列表上的写操作；其余操作收进「查看」页） ──
  const [busy, setBusy] = useState(false)
  /** 删除任务进行中（2026-11-30）：点「删除」后确认框保持打开、按钮转「删除中…」，直到 RPC 回来。 */
  const [delBusy, setDelBusy] = useState(false)
  /** 待二次确认删除的任务；用通用 ConfirmDialog（不自己写弹层）。 */
  const [confirmDel, setConfirmDel] = useState<TeamTaskWire | null>(null)
  /**
   * 删除任务时是否连带删除该负责人名下的常驻职责（2026-11-30 用户口径：默认选中）。
   * 职责与任务无外键、只挂在员工名下，所以这里删的是「负责人全部职责」，勾选框会列明条数。
   */
  const [delAlsoRemoveRoutines, setDelAlsoRemoveRoutines] = useState(true)
  /** 打开某个任务的删除框：连带勾选一律重置为默认选中，不继承上次的取消状态。 */
  const openDelConfirm = (t: TeamTaskWire) => {
    setDelAlsoRemoveRoutines(true)
    setConfirmDel(t)
  }
  /**
   * 删除影响预览（2026-11-14）：打开确认框时向后台要「会删什么 / 留什么」。
   * 与删员工/删群同一套（`taskRemovePreview`），只读不改数据。
   */
  const [delPreview, setDelPreview] = useState<{ loading: boolean; data: PurgePreview | null; error: string | null } | null>(null)
  /** 待二次确认「通过验收」的任务（打回仍用 prompt 填原因，ConfirmDialog 无输入框）。 */
  const [confirmAccept, setConfirmAccept] = useState<TeamTaskWire | null>(null)
  /** 待二次确认「确认派发」的任务（驳回仍用 prompt 填原因）。 */
  const [confirmDispatch, setConfirmDispatch] = useState<TeamTaskWire | null>(null)
  const removeTask = async (t: TeamTaskWire, alsoRemoveRoutines: boolean): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    setDelBusy(true)
    let ok = false
    try {
      await rpc.taskRemove(t.id)
      onChanged()
      ok = true
      // 连带删除负责人名下常驻职责（默认勾选）：任务已删不可回滚，职责删除失败只如实提示、不回滚任务。
      if (ok && alsoRemoveRoutines) {
        const owned = routinesOf(t.ownerId)
        const failed: string[] = []
        for (const r of owned) {
          try {
            await rpc.routineRemove(r.id)
          } catch {
            failed.push(r.name)
          }
        }
        if (owned.length > 0) onRoutinesChanged?.()
        if (failed.length > 0) {
          window.alert(`任务已删除，但以下常驻职责删除失败，请到职责页手动处理：\n${failed.join('、')}`)
        }
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setDelBusy(false)
      setBusy(false)
    }
    return ok
  }

  /**
   * 删除弹框打开时拉一份「影响预览」（只读 RPC）。
   * 为什么不像以前那样只写一句「不可恢复」：真正会被删掉的是**任务会话正文**和
   * `tasks/<id8>-<标题>/` 里的产物文件，这两样不写清楚没人知道点下去丢了什么。
   */
  useEffect(() => {
    if (confirmDel === null) {
      setDelPreview(null)
      return
    }
    let alive = true
    setDelPreview({ loading: true, data: null, error: null })
    void rpc
      .taskRemovePreview(confirmDel.id)
      .then((data) => {
        if (alive) setDelPreview({ loading: false, data, error: null })
      })
      .catch((err: unknown) => {
        if (alive) {
          setDelPreview({
            loading: false,
            data: null,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })
    return () => {
      alive = false
    }
    // rpc 由上层 useMemo 提供（稳定对象），不进依赖避免重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmDel])

  /** 预览里的阻断原因（有后继任务依赖它时后端会拒绝删除）；有值时禁用确认。 */
  const delPreviewBlockers = delPreview?.data?.blockers ?? []
  /** 预览还没回来 → 禁确认，避免「没看清就点删」。 */
  const delPreviewPending = delPreview === null || delPreview.loading
  /** 待删任务负责人名下的常驻职责（仅这些会被连带删除；没有则不显示勾选框）。 */
  const delOwnedRoutines = confirmDel === null ? [] : routinesOf(confirmDel.ownerId)

  /** 影响清单（ConfirmDialog 的 children）：摘要标签 → 阻断 → 将删除 → 保留。 */
  const renderDelPreview = () => {
    if (delPreviewPending) {
      return <p className={styles.delPreviewHint}>正在统计将被删除的数据…</p>
    }
    if (delPreview.error !== null) {
      return (
        <p className={styles.delPreviewHint}>
          影响预览加载失败：{delPreview.error}
          <br />
          仍可删除，但这里只剩通用说明，请谨慎确认。
        </p>
      )
    }
    const data = delPreview.data
    if (data === null) return null
    return (
      <>
        {data.highlights.length > 0 && (
          <div className={styles.delPreviewChips}>
            {data.highlights.map((h) => (
              <span key={h} className={styles.delPreviewChip}>
                {h}
              </span>
            ))}
          </div>
        )}
        {data.blockers.length > 0 && (
          <ul className={styles.delPreviewBlockers}>
            {data.blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        )}
        {data.removes.map((group) => (
          <div key={`rm-${group.label}`}>
            <h4>将删除 · {group.label}</h4>
            <ul>
              {group.items.map((item, i) => (
                <li key={`rm-${group.label}-${String(i)}`} data-tone="drop">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
        {data.keeps.map((group) => (
          <div key={`kp-${group.label}`}>
            <h4>保留 · {group.label}</h4>
            <ul>
              {group.items.map((item, i) => (
                <li key={`kp-${group.label}-${String(i)}`} data-tone="keep">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </>
    )
  }

  // ── 交付验收（2026-11-01）：通过 / 打回 ──
  /**
   * 打回**必须问原因**：员工下一轮只看得见这句话。空原因等于让他猜，猜错一轮就是白跑。
   * 打回原因用 prompt（ConfirmDialog 没有输入框，不能复用）；「通过」的二次确认走通用 ConfirmDialog。
   */
  const reviewTask = async (t: TeamTaskWire, decision: 'accept' | 'reject') => {
    if (busy) return
    let note: string | undefined
    if (decision === 'reject') {
      const raw = window.prompt(`打回任务「${t.title}」——请写明原因（员工只会看到这句话）：`, '')
      if (raw === null) return
      if (raw.trim() === '') {
        window.alert('打回必须说明原因。')
        return
      }
      note = raw.trim()
    }
    setBusy(true)
    try {
      await rpc.taskReview(t.id, t.revision, decision, note)
      onChanged()
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // ── 派发确认（2026-11-01）：批准 / 驳回 ──
  /**
   * 驳回**必须问原因**：Lead 下一轮只看得见这句话，一句「不批」等于让它原样再提一遍。
   * 驳回原因用 prompt（ConfirmDialog 无输入框）；「批准」的二次确认走通用 ConfirmDialog ——
   * 这条一点头，员工的任务会话就会被叫醒开工。
   */
  const dispatchReview = async (t: TeamTaskWire, decision: 'approve' | 'reject') => {
    if (busy) return
    let note: string | undefined
    if (decision === 'reject') {
      const raw = window.prompt(`驳回任务「${t.title}」—— 请写明原因（Lead 只会看到这句话，据此改方案）：`, '')
      if (raw === null) return
      if (raw.trim() === '') {
        window.alert('驳回必须说明原因。')
        return
      }
      note = raw.trim()
    }
    setBusy(true)
    try {
      await rpc.taskDispatchReview(t.id, t.revision, decision, note)
      onChanged()
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 待确认派发「建人」（2026-12-01）：按任务预填岗位建人 → 入群 → 改派 → 直接开工。
   *
   * 建员工是**持久写入**，所以先过一次确认（岗位与沙箱都写在提示里，别让人以为只是「派给某人」）。
   * 与群聊待确认条走同一个 RPC，两边状态天然同步（同一行 dispatch_state + revision CAS）。
   */
  const createAssigneeFor = async (t: TeamTaskWire) => {
    if (busy) return
    const ok = window.confirm(
      `新建员工承接任务「${t.title}」？\n\n` +
        '岗位按任务内容预填（前端/H5 类 → 前端开发工程师），沙箱为 workspace-write（能写代码与文件），' +
        '创建后立即加入本群并开工。',
    )
    if (!ok) return
    setBusy(true)
    try {
      await rpc.taskDispatchCreateAssignee(t.id, t.revision)
      onChanged()
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // ── 常驻职责（2026-11-30）：按负责人建索引，供「职责」按钮判定 + 删除时连带删除 ──
  /** 名下有职责的员工 id 集合；职责挂在员工名下、与任务无外键，按负责人反查。 */
  const routineOwnerIds = useMemo(
    () => new Set(routines.map((r) => r.employeeId).filter((id) => id !== '')),
    [routines],
  )
  /** 取某个员工名下的职责明细（删除勾选框列出具体名称 + 逐条调 routineRemove）。 */
  function routinesOf(ownerId: string | null): RoutineWire[] {
    return ownerId === null ? [] : routines.filter((r) => r.employeeId === ownerId)
  }

  // ── 两级分组 + 折叠 + 分页（主任务计数，每页默认 10；子任务跟随主任务不占页额） ──
  const groups = useMemo(() => groupTasks(tasks), [tasks])
  /** 展开的根任务 id 集合（**默认全部折叠**，点 ▸ 展开 / ▾ 收起）。 */
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(10)
  // 任务集变化（tab 切换 / 搜索 / 刷新）→ 回第一页
  useEffect(() => {
    setPage(1)
  }, [tasks])
  const pageCount = Math.max(1, Math.ceil(groups.length / size))
  const safePage = Math.min(page, pageCount)
  const pageRows = groups.slice((safePage - 1) * size, safePage * size)

  const employeeName = (id: string): string => employees.find((e) => e.id === id)?.name ?? id
  /** 协办子任务的原任务标题（原任务不在当前可见集时回落 null）。 */
  const parentTitleOf = (t: TeamTaskWire): string | null => {
    if (t.parentTaskId === null) return null
    return tasks.find((x) => x.id === t.parentTaskId)?.title ?? null
  }
  /** 负责人口径（2026-12-05 改）：只认真实 owner；没指派就留空，不拿群调度者冒充负责人。 */
  const ownerText = (t: TeamTaskWire): { text: string; tip: string } => {
    if (t.ownerId !== null) return { text: employeeName(t.ownerId), tip: `负责人：${employeeName(t.ownerId)}` }
    return { text: '', tip: '尚未指派负责人（群调度者 Lead 不是执行人）；可在群里 @ 指定员工，或点「查看」改派。' }
  }

  /**
   * 一行任务（主/子共用一套固定列宽类；子任务在名称列内部缩进，不动行级布局）。
   *
   * `doneCount`：汇总容器下的子任务里已完成的条数（父行折叠时显示「3/5 完成」）。
   * `childIds`：主行汇总子任务执行次数的 id 列表（真正干活的是子任务，父行只显示合计）。
   */
  const renderRow = (t: TeamTaskWire, isMain: boolean, childCount: number, isOpen: boolean, doneCount = 0, childIds: readonly string[] = []) => {
    const st = statusOf(t)
    const owner = ownerText(t)
    const runCount = (attemptCounts[t.id] ?? 0) + childIds.reduce((n, id) => n + (attemptCounts[id] ?? 0), 0)
    // 汇总容器（2026-11-26）：一次派 ≥2 条时后端建的父任务（checkpoint.stage='container'）。
    // 它不开工、没有独立任务会话，所以不显示「对话」——点了只会开出一个空会话。
    const isContainer = t.checkpoint?.stage === 'container'
    const isMainOpenable = isMain && t.ownerId !== null && onOpenTaskChat !== undefined && !isContainer
    return (
      <div key={t.id} className={`${styles.taskRow} ${isMain ? styles.taskRowMain : styles.taskRowSub}`}>
        {/* 任务名称（固定列宽）：主任务带折叠箭头；子任务缩进（状态在「状态」列） */}
        <span className={styles.taskCellName} title={t.title}>
          {isMain ? (
            childCount > 0 ? (
              <button
                type="button"
                className={isOpen ? `${styles.taskChevron} ${styles.taskChevronOpen}` : styles.taskChevron}
                title={isOpen ? '收起子任务' : `展开 ${childCount} 个子任务`}
                onClick={() => toggleExpand(t.id)}
              >
                ›
              </button>
            ) : (
              /* 无子任务：不渲染可点箭头，只留等宽隐形占位，标题与有子任务的行对齐（2026-12-07）。 */
              <span className={`${styles.taskChevron} ${styles.taskChevronGhost}`} aria-hidden="true">›</span>
            )
          ) : (
            <span className={styles.taskSubIndent} aria-hidden="true" />
          )}
          <span className={styles.taskNameText}>{t.title}</span>
          {t.delegateKind === 'assist' && (
            <span
              className={styles.taskDelegateBadge}
              title={parentTitleOf(t) !== null ? `协办自：${parentTitleOf(t)}` : '协办任务'}
            >
              协办
            </span>
          )}
          {t.delegateKind === 'forward' && (
            <span className={styles.taskDelegateBadge} title="由同事转派接手">转派</span>
          )}
          {/* 汇总标记（2026-11-26）：一眼看出这条是「这组活的总账」，不是另一件活 */}
          {isContainer && (
            <span className={styles.taskDelegateBadge} title="汇总任务：展开可看它的全部子任务；子任务全部结束后自动完成">
              汇总
            </span>
          )}
          {isMain && !isOpen && childCount > 0 && (
            <span className={styles.taskSubCount} title={isContainer ? `子任务已完成 ${doneCount}/${childCount}` : undefined}>
              {isContainer ? `${doneCount}/${childCount}` : `${childCount}子`}
            </span>
          )}
          {/* 执行次数（2026-12-05）：一行 = 一次真实开工（认领/重试/重派），点「查看」看逐次时间/结果/原因。 */}
          {runCount > 0 && (
            <span
              className={styles.taskRunCount}
              title={`累计执行 ${runCount} 次${childIds.length > 0 ? '（含子任务）' : ''}；点「查看」看每次的时间、状态与原因`}
            >
              执行 {runCount} 次
            </span>
          )}
        </span>
        <span className={styles.taskCellOwner} title={owner.tip}>
          {owner.text}
          {t.delegateKind === 'forward' && t.delegatedFromOwnerId !== null && (
            <span className={styles.taskDelegateFrom}>由 {employeeName(t.delegatedFromOwnerId)} 转交</span>
          )}
        </span>
        <span className={styles.taskCellDesc} title={t.description ?? '（无描述）'}>
          {t.description ?? ''}
        </span>
        <span className={styles.taskCellTime} title={`开始 ${fmtDateTime(startAt(t))}`}>{fmtTimeShort(startAt(t))}</span>
        <span className={styles.taskCellTime} title={endAt(t) === null ? '未结束' : `结束 ${fmtDateTime(endAt(t)!)}`}>
          {endAt(t) === null ? '—' : fmtTimeShort(endAt(t)!)}
        </span>
        <span className={styles.taskCellStatus}>
          <span className={st.cls} title={st.tip}>{st.label}</span>
        </span>
        <span className={styles.taskCellOps}>
          {t.dispatchState === 'proposed' && (
            <>
              <button
                type="button"
                className={styles.chatSend}
                disabled={busy}
                title="确认派发：放行并叫醒负责人开工（有前置任务未完成时只放行、不抢跑）"
                onClick={() => setConfirmDispatch(t)}
              >
                批准
              </button>
              {/* 建人（2026-12-01）：拟派的人不对口时，直接按任务内容建一名可读写员工，
                  入群并立刻开工 —— 与群聊待确认条同一个接口，两处谁先处理另一处刷新即消失。 */}
              <button
                type="button"
                className={styles.teamRemoveMember}
                disabled={busy}
                title="按任务内容新建一名可读写员工（workspace-write），加入本群并直接承接这条任务"
                onClick={() => void createAssigneeFor(t)}
              >
                建人
              </button>
              <button
                type="button"
                className={styles.teamRemoveMember}
                disabled={busy}
                title="驳回草案：任务作废，Lead 会收到原因（必须写清，它只看得见这句话）"
                onClick={() => void dispatchReview(t, 'reject')}
              >
                驳回
              </button>
            </>
          )}
          {t.reviewState === 'submitted' && (
            <>
              <button
                type="button"
                className={styles.chatSend}
                disabled={busy}
                title="验收通过：任务结算，后继串行任务自动开工"
                onClick={() => setConfirmAccept(t)}
              >
                通过
              </button>
              <button
                type="button"
                className={styles.teamRemoveMember}
                disabled={busy}
                title="打回返工：员工会收到原因（必须写清，他只看得见这句话）"
                onClick={() => void reviewTask(t, 'reject')}
              >
                打回
              </button>
            </>
          )}
          {isMainOpenable && (
            <button
              type="button"
              className={styles.chatSend}
              title={`与「${employeeName(t.ownerId!)}」就该任务对话（独立会话）`}
              onClick={() => onOpenTaskChat!(t.ownerId!, t.id)}
            >
              对话
            </button>
          )}
          {/* 「查看」主子任务都可进详情页；「对话」仍是主任务专属（子任务不单独开会话）。 */}
          <button type="button" className={styles.chatSend} title="查看任务详情与执行轴" onClick={() => onViewTask(t.id, t.title)}>
            查看
          </button>
          <button type="button" className={styles.chatSend} title="查看任务产物（工作空间里开工后新写出的文件）" onClick={() => onTaskArtifacts(t.id, t.title)}>
            产物
          </button>
          <button type="button" className={styles.chatSend} title="任务审计（token 消耗 / 模型调用链 / 工具调用 / 权限审批）" onClick={() => onTaskAudit(t.id, t.title)}>
            审计
          </button>
          {/* 常驻职责（2026-11-30）：职责挂在员工名下、与任务无外键，按「负责人有名下职责」判定；
              点开即跳职责列表页并预筛该负责人（不直接进表单——一个员工可能有多条职责）。 */}
          {onOpenRoutine !== undefined && t.ownerId !== null && routineOwnerIds.has(t.ownerId) && (
            <button
              type="button"
              className={styles.chatSend}
              title={`查看「${employeeName(t.ownerId)}」的常驻职责（定时/事件自动开工）`}
              onClick={() => onOpenRoutine(t.ownerId!)}
            >
              职责
            </button>
          )}
          <button type="button" className={styles.teamRemoveMember} disabled={busy} title="删除该任务（不可恢复）" onClick={() => openDelConfirm(t)}>
            删除
          </button>
        </span>
      </div>
    )
  }

  return (
    <>
      {tab === 'active' && approvals.length > 0 && (
        <>
          <div className={styles.teamSectionTitle}>⚠ 等待授权（{approvals.length}）</div>
          <ul className={styles.teamMembers}>
            {approvals.map((a) => (
              <li key={a.id} className={styles.teamMember}>
                <span className={styles.teamMemberName}>
                  {a.employeeName ?? '未知员工'} · {a.toolName}
                  <span className={a.escalation ? styles.badgeDisabled : styles.badgeActive}>
                    {a.escalation ? '提权·高危' : '待确认'}
                  </span>
                </span>
                <span className={styles.teamMemberRole}>
                  {a.taskTitle != null ? `任务「${a.taskTitle}」` : a.chatKind === 'chat' ? '单聊会话' : '员工会话'}
                  {' · '}
                  {a.reason.length > 120 ? `${a.reason.slice(0, 120)}…` : a.reason}
                  {a.blockedReason != null ? ` · ${a.blockedReason}` : ''}
                  {' · 剩余 '}
                  {remainText(a.expiresAt, a.askedAt)}
                </span>
                <button
                  className={styles.chatSend}
                  type="button"
                  disabled={approvalBusy !== null}
                  title={`放行这次 ${a.toolName} 操作（仅本次）`}
                  onClick={() => void decideApproval(a, true)}
                >
                  {approvalBusy === a.id ? '处理中…' : '允许'}
                </button>
                <button
                  className={styles.teamRemoveMember}
                  type="button"
                  disabled={approvalBusy !== null}
                  title="拒绝这次操作（员工会收到拒绝并自行调整做法）"
                  onClick={() => void decideApproval(a, false)}
                >
                  拒绝
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {approvalNotice !== null && <div className={styles.chatHint}>{approvalNotice}</div>}

      {/* 待答复（2026-11-30）：问题正文 + 行内答复，不必跳详情页。
          askedTo 标出来 —— Lead 的问题和真人的问题落在不同人手里，不标就没人认领。 */}
      {tab === 'ask' && tasks.length > 0 && (
        <div className={styles.askInlineSection}>
          <div className={styles.teamSectionTitle}>待答复 · 员工已挂起（SLA 暂停）</div>
          <ul className={styles.askInlineList}>
            {tasks.map((t) => (
              <li key={t.id} className={styles.askInlineItem}>
                <div className={styles.askInlineHead}>
                  <span className={styles.askInlineTitle} title={t.title}>{t.title}</span>
                  <span
                    className={styles.askInlineTo}
                    title={t.askedTo === 'lead' ? '问题投给了 Lead（真人可在任务板代答）' : '联系不上 Lead，转等真人答复'}
                  >
                    {t.askedTo === 'lead' ? '问 Lead' : t.askedTo === 'human' ? '问真人' : '等待答复'}
                  </span>
                </div>
                <div className={styles.askInlineQuestion}>{t.askQuestion ?? '（未记录问题正文，请点「查看」进详情页）'}</div>
                {t.askedAt !== null && (
                  <div className={styles.askInlineTime}>提出于 {fmtDateTime(t.askedAt)}</div>
                )}
                <div className={styles.askInlineOps}>
                  <input
                    className={styles.askInlineInput}
                    type="text"
                    value={askAnswers[t.id] ?? ''}
                    placeholder="输入答复，直接送进员工任务会话…"
                    onChange={(e) => setAskAnswers((prev) => ({ ...prev, [t.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void answerAskInline(t)
                    }}
                  />
                  <button
                    type="button"
                    className={styles.chatSend}
                    disabled={askBusy !== null}
                    onClick={() => void answerAskInline(t)}
                  >
                    {askBusy === t.id ? '答复中…' : '答复'}
                  </button>
                  <button type="button" className={styles.chatSend} onClick={() => onViewTask(t.id, t.title)}>查看</button>
                </div>
              </li>
            ))}
          </ul>
          {askNotice !== null && <div className={styles.chatHint}>{askNotice}</div>}
        </div>
      )}

      {/* F2 投递异常（死信）：2026-12-09 起独立成「投递失败」tab，列表化展示。
          每条默认收起，只显示来源/摘要/重试次数；点普通「展开」按钮才看 payload 与重投/归档操作。 */}
      {tab === 'dlq' && (
        <>
          <div className={styles.teamSectionTitle}>
            <span className={styles.teamMemberName}>
              ⚠ 投递失败消息（{deadLetters.length}）
            </span>
            {deadLetters.length > 0 && (
              <button
                type="button"
                className={styles.headGhost}
                disabled={dlqBusy !== null}
                title="全部归档：不再重投，正文留在库里可取证"
                onClick={() => setConfirmPurge(true)}
              >
                {dlqBusy === '*' ? '归档中…' : '全部归档'}
              </button>
            )}
          </div>
          <div className={styles.dlqExplain}>
            投递 = 系统把任务/消息送进员工会话；多次重试仍失败后停在这里，系统不再自动重投。
            下一步：点「展开」看原文 → 任务仍在进行/待处理时可「重投」（已删除/叫停/完成的任务不能重投），确认无用就「删除」（真删、不可恢复；「全部归档」则保留正文取证）。
          </div>
          {deadLetters.length === 0 && (
            <div className={styles.boardState}>暂无投递失败消息——正常运行时这里是空的。</div>
          )}
          {deadLetters.length > 0 && (
            <ul className={styles.teamMembers}>
              {deadLetters.map((d) => (
                <li key={d.id} className={`${styles.teamMember} ${styles.dlqItem}`}>
                  <div className={styles.dlqRow}>
                    <span className={styles.teamMemberName}>
                      {mailBoxLabel(d.mailbox)} · {d.kind === 'task' ? '任务派发' : d.kind}
                    </span>
                    <span className={styles.teamMemberRole} title={d.payload}>
                      {deadLetterPreview(d.payload)} · 重试 {d.deliveryAttempts} 次 · {fmtDateTime(d.deadLetteredAt ?? d.createdAt)}
                    </span>
                    <button
                      type="button"
                      className={styles.headGhost}
                      title={dlqExpanded === d.id ? '收起详情' : '展开详情（重投 / 归档）'}
                      onClick={() => setDlqExpanded((v) => (v === d.id ? null : d.id))}
                    >
                      {dlqExpanded === d.id ? '▾ 收起' : '▸ 展开'}
                    </button>
                    <button
                      type="button"
                      className={styles.teamRemoveMember}
                      disabled={dlqBusy !== null}
                      title="删除这条投递失败消息（真删，不可恢复）"
                      onClick={() => setConfirmDlqDelete(d)}
                    >
                      删除
                    </button>
                  </div>
                  {dlqExpanded === d.id && (
                    <div className={styles.dlqDetail}>
                      <div className={styles.dlqPayload}>{d.payload}</div>
                      <div className={styles.dlqActions}>
                        <button
                          type="button"
                          className={styles.headGhost}
                          disabled={dlqBusy !== null}
                          title="清掉死信标记并重新入队（后台下一轮投递时重试）"
                          onClick={() => void reviveDeadLetter(d)}
                        >
                          {dlqBusy === d.id ? '重投中…' : '重投'}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {dlqNotice !== null && <div className={styles.chatHint}>{dlqNotice}</div>}
        </>
      )}

      {/* 任务列表区：投递失败 tab 下不渲染任务表（只显示上面的死信列表）。 */}
      {tab !== 'dlq' && <div className={styles.taskListSection}>
        <div className={styles.taskListWrap}>
          <div className={`${styles.taskList} ${groups.length > 0 ? styles.taskListWithPager : ''}`}>
            {/* 表头：与数据行同一套固定列宽类 → 各行严格对齐 */}
            <div className={`${styles.taskRow} ${styles.taskHeadRow}`}>
              <span className={styles.taskCellName}><span className={styles.taskChevronPlaceholder} />任务名称</span>
              <span className={styles.taskCellOwner}>负责人</span>
              <span className={styles.taskCellDesc}>任务描述</span>
              <span className={styles.taskCellTime}>开始时间</span>
              <span className={styles.taskCellTime}>结束时间</span>
              <span className={styles.taskCellStatus}>状态</span>
              <span className={styles.taskCellOps}>操作</span>
            </div>
            {loading && <div className={styles.boardState}>加载中…</div>}
            {!loading && groups.length === 0 && (
              <div className={styles.boardState}>
                {tab === 'history'
                  ? '暂无历史任务（已完成的任务会归档到这里）。'
                  : tab === 'review'
                    ? '暂无待验收任务——员工交付后会停在这里等你点头，通过才结算并解锁后继任务。'
                    : tab === 'ask'
                      ? '暂无待答复的求助——员工卡住时用 task_ask 提问，任务会挂起（SLA 暂停）并在这一栏等你。'
                      : '暂无任务——点右上角「发布任务」创建，或由调度者 Lead 规划拆解。'}
              </div>
            )}
            {pageRows.map(({ task, children }) => (
              <div key={task.id} className={styles.taskGroup}>
                {/* doneCount：折叠态下面板直接显示「已完成 3/5」，不用人展开逐条数 */}
                {renderRow(
                  task,
                  true,
                  children.length,
                  expanded.has(task.id),
                  children.filter((c) => c.status === 'completed').length,
                  children.map((c) => c.id),
                )}
                {expanded.has(task.id) && children.map((c) => renderRow(c, false, 0, false))}
              </div>
            ))}
          </div>
        </div>
        {groups.length > 0 && (
          <TaskPager
            page={safePage}
            pageCount={pageCount}
            size={size}
            sizeOptions={[10, 20, 50]}
            total={groups.length}
            disabled={loading}
            onPageChange={setPage}
            onSizeChange={(n) => {
              setSize(n)
              setPage(1)
            }}
          />
        )}
      </div>}

      {confirmDel !== null && (
        <ConfirmDialog
          title="删除任务"
          width={560}
          description={
            <>
              确定删除任务「<strong>{confirmDel.title}</strong>」吗？下面是这次删除的完整影响，
              <strong>确认后不可恢复</strong>。若它是主任务，展开在它名下的子任务会一起删除。
            </>
          }
          confirmText={delBusy ? '删除中…' : '删除'}
          danger
          confirmDisabled={delBusy || delPreviewPending || delPreviewBlockers.length > 0}
          confirmDisabledReason={
            delBusy
              ? '正在删除，请稍候…'
              : delPreviewPending
                ? '正在统计影响范围，请稍候…'
                : delPreviewBlockers[0]
          }
          onConfirm={() => {
            const t = confirmDel
            // 不立刻关弹窗：删除 RPC 可能要清会话/工作目录，留着「删除中…」防止重复点
            void removeTask(t, delAlsoRemoveRoutines).then((ok) => {
              if (ok) setConfirmDel(null)
            })
          }}
          onCancel={() => {
            if (!delBusy) setConfirmDel(null)
          }}
        >
          {delBusy && <p className={styles.delPreviewHint}>正在删除任务及其关联数据，请稍候…</p>}
          {renderDelPreview()}
          {delOwnedRoutines.length > 0 && (
            <label className={styles.delRoutineToggle}>
              <input
                type="checkbox"
                checked={delAlsoRemoveRoutines}
                disabled={delBusy}
                onChange={(e) => setDelAlsoRemoveRoutines(e.target.checked)}
              />
              <span>
                同时删除「{employeeName(confirmDel?.ownerId ?? '')}」名下的 <strong>{delOwnedRoutines.length}</strong> 条常驻职责：
                {delOwnedRoutines.map((r) => r.name).join('、')}
              </span>
            </label>
          )}
        </ConfirmDialog>
      )}

      {confirmPurge && (
        <ConfirmDialog
          title="归档全部投递失败消息"
          description={
            <>
              归档全部 {deadLetters.length} 条投递失败消息？归档后不再重投
              （正文仍保留在库里，可取证）。
            </>
          }
          confirmText="归档"
          danger
          onConfirm={() => {
            setConfirmPurge(false)
            void purgeDeadLetters()
          }}
          onCancel={() => setConfirmPurge(false)}
        />
      )}

      {confirmDlqDelete !== null && (
        <ConfirmDialog
          title="删除投递失败消息"
          description={
            <>
              删除这条投递失败消息？<strong>删除后不可恢复</strong>
              （若只是不想再看到但想留证，请改用「全部归档」）。
            </>
          }
          confirmText={dlqBusy === confirmDlqDelete.id ? '删除中…' : '删除'}
          danger
          confirmDisabled={dlqBusy !== null}
          onConfirm={() => {
            const item = confirmDlqDelete
            setConfirmDlqDelete(null)
            void deleteDeadLetter(item)
          }}
          onCancel={() => setConfirmDlqDelete(null)}
        />
      )}

      {confirmAccept !== null && (
        <ConfirmDialog
          title="通过验收"
          description={
            <>
              通过验收「<strong>{confirmAccept.title}</strong>」？通过后任务结算，
              后继串行任务会自动开工。
            </>
          }
          confirmText="通过"
          onConfirm={() => {
            const t = confirmAccept
            setConfirmAccept(null)
            void reviewTask(t, 'accept')
          }}
          onCancel={() => setConfirmAccept(null)}
        />
      )}

      {confirmDispatch !== null && (
        <ConfirmDialog
          title="确认派发"
          description={
            <>
              确认派发「<strong>{confirmDispatch.title}</strong>」？确认后会立刻叫醒负责人开工。
            </>
          }
          confirmText="确认派发"
          onConfirm={() => {
            const t = confirmDispatch
            setConfirmDispatch(null)
            void dispatchReview(t, 'approve')
          }}
          onCancel={() => setConfirmDispatch(null)}
        />
      )}
    </>
  )
}

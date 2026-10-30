/**
 * 任务板列表（2026-10-30 改版）—— 只负责「看」：
 *
 *   两级显示（主任务 / 子任务，子任务按 blockedBy 依赖链归到根主任务名下）
 *   + 分页（默认 10 条/页，复用 dasep-component 的 ViewPager，与全域数映列表同款）
 *   + 行内列：任务名称 / 负责人（未指派回落团队调度者 Lead）/ 描述（超长省略、悬浮看全文）
 *             / 开始时间 / 结束时间 / 状态 + 按钮（对话、查看、产物、删除）。
 *
 * 「对话 / 查看」只有**主任务**显示：子任务由 Lead 协调，不单独开会话与详情页；
 * 「产物 / 删除」主子任务都有。
 *
 * 取数与过滤（tab / 搜索 / 团队·员工）在 TaskBoardPanel：一次拉全团队任务，
 * 前端过滤后把**当前 tab 的平面任务列表**传进来，这里只做分组 + 分页 + 行操作。
 *
 * 「等待授权」区块保留在本组件（员工无 UI 会话的授权请求，真人是唯一处理入口，
 * 5s 轮询仅进行中 tab）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ViewPager } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeApprovalWire, TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/** 状态展示（badge 类名与文案；叫停的任务 status 仍是 completed，优先看 cancelledAt）。 */
function statusOf(t: TeamTaskWire): { label: string; cls: string } {
  if (t.cancelledAt !== null) return { label: '已叫停', cls: styles.badgeDisabled }
  if (t.status === 'pending') return { label: '待认领', cls: styles.badgeDisabled }
  if (t.status === 'in_progress') return { label: '进行中', cls: styles.badgeActive }
  return { label: '已完成', cls: styles.badgeTaskDone }
}

/** 开始时间 = 认领开工时刻；没认领过回落创建时刻（发布即开始计时）。 */
function startAt(t: TeamTaskWire): number {
  return t.claimedAt ?? t.createdAt
}

/** 结束时间 = 叫停时刻；自然完成的看 updatedAt；未结束 null。 */
function endAt(t: TeamTaskWire): number | null {
  if (t.cancelledAt !== null) return t.cancelledAt
  return t.status === 'completed' ? t.updatedAt : null
}

function fmtDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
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
    while (cur.blockedBy.length > 0) {
      const parent = byId.get(cur.blockedBy[0] ?? '')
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

export default function TaskBoard({ tasks, loading, tab, employees, teams, rpc, teamIds, onOpenTaskChat, onViewTask, onTaskArtifacts, onChanged }: {
  /** 当前 tab 已过滤的平面任务列表（分组/分页在本组件做）。 */
  tasks: TeamTaskWire[]
  loading: boolean
  /** 当前 tab：active 才轮询「等待授权」；history 只读台账。 */
  tab: 'active' | 'history'
  employees: EmployeeDetail[]
  teams: TeamDetail[]
  rpc: EmployeeRpc
  /** 授权轮询范围（全部团队 id；任务已不限定单团队）。 */
  teamIds: string[]
  /** 主任务「对话」：打开该任务独立会话（owner 未指派时按钮不渲染）。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
  /** 主任务「查看」：跳转查看页（基本信息 + 任务轴）。 */
  onViewTask: (taskId: string) => void
  /** 「产物」：跳转产物页（主/子任务都有）。 */
  onTaskArtifacts: (taskId: string) => void
  /** 行内写操作（删除）成功后通知面板重载任务列表。 */
  onChanged: () => void
}) {
  // ── 等待授权（员工无 UI 会话的授权请求；5s 轮询，仅进行中 tab） ──
  const [approvals, setApprovals] = useState<EmployeeApprovalWire[]>([])
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null)
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null)

  const loadApprovals = async () => {
    try {
      const all = await Promise.all(
        teamIds.map((id) => rpc.approvalPending({ teamId: id }).catch(() => [] as readonly EmployeeApprovalWire[])),
      )
      setApprovals(all.flat() as EmployeeApprovalWire[])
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

  // ── 删除（唯一留在列表上的写操作；其余操作收进「查看」页） ──
  const [busy, setBusy] = useState(false)
  const removeTask = async (t: TeamTaskWire) => {
    if (busy) return
    if (!window.confirm(`确定删除任务「${t.title}」？删除后不可恢复（子任务的依赖会悬空，将按主任务显示）。`)) return
    setBusy(true)
    try {
      await rpc.taskRemove(t.id)
      onChanged()
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // ── 两级分组 + 分页（主任务计数，每页默认 10；子任务跟随主任务不占页额） ──
  const groups = useMemo(() => groupTasks(tasks), [tasks])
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
  const teamOf = (t: TeamTaskWire): TeamDetail | undefined => teams.find((tm) => tm.id === t.teamId)
  /** 负责人口径（2026-10-30 拍板）：指派了负责人显示负责人；否则回落团队调度者（Lead）。 */
  const ownerText = (t: TeamTaskWire): { text: string; tip: string } => {
    if (t.ownerId !== null) return { text: employeeName(t.ownerId), tip: `负责人：${employeeName(t.ownerId)}` }
    const lead = teamOf(t)?.leadName ?? null
    if (lead !== null) return { text: `${lead}（调度）`, tip: `未指派负责人，由调度者（Lead）${lead} 分派` }
    return { text: '—', tip: '未指派负责人，团队也未设置 Lead' }
  }

  /** 一行任务（主/子共用；子任务多一个缩进 class）。 */
  const renderRow = (t: TeamTaskWire, isMain: boolean) => {
    const st = statusOf(t)
    const owner = ownerText(t)
    const isMainOpenable = isMain && t.ownerId !== null && onOpenTaskChat !== undefined
    return (
      <div key={t.id} className={`${styles.taskRow} ${isMain ? styles.taskRowMain : styles.taskRowSub}`}>
        <span className={styles.taskCellName} title={t.title}>
          {isMain ? t.title : `↳ ${t.title}`}
          <span className={st.cls}>{st.label}</span>
        </span>
        <span className={styles.taskCellOwner} title={owner.tip}>{owner.text}</span>
        <span className={styles.taskCellDesc} title={t.description ?? '（无描述）'}>
          {t.description ?? '—'}
        </span>
        <span className={styles.taskCellTime}>{fmtDateTime(startAt(t))}</span>
        <span className={styles.taskCellTime}>{endAt(t) === null ? '—' : fmtDateTime(endAt(t)!)}</span>
        <span className={styles.taskCellStatus}>{st.label}</span>
        <span className={styles.taskCellOps}>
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
          {isMain && (
            <button type="button" className={styles.chatSend} title="查看任务详情与执行轴" onClick={() => onViewTask(t.id)}>
              查看
            </button>
          )}
          <button type="button" className={styles.chatSend} title="查看任务产物（工作空间里开工后新写出的文件）" onClick={() => onTaskArtifacts(t.id)}>
            产物
          </button>
          <button type="button" className={styles.teamRemoveMember} disabled={busy} title="删除该任务（不可恢复）" onClick={() => void removeTask(t)}>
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

      <div className={styles.taskList}>
        <div className={`${styles.taskRow} ${styles.taskHeadRow}`}>
          <span>任务名称</span>
          <span>负责人</span>
          <span>任务描述</span>
          <span>开始时间</span>
          <span>结束时间</span>
          <span>状态</span>
          <span>操作</span>
        </div>
        {loading && <div className={styles.chatHint}>加载中…</div>}
        {!loading && groups.length === 0 && (
          <div className={styles.chatHint}>
            {tab === 'history' ? '暂无历史任务（已完成的任务会归档到这里）。' : '暂无任务——点右上角「发布任务」创建，或由调度者 Lead 规划拆解。'}
          </div>
        )}
        {pageRows.map(({ task, children }) => (
          <div key={task.id} className={styles.taskGroup}>
            {renderRow(task, true)}
            {children.map((c) => renderRow(c, false))}
          </div>
        ))}
      </div>
      {groups.length > 0 && (
        <ViewPager
          page={safePage}
          pageCount={pageCount}
          size={size}
          sizeOptions={[10, 20, 50]}
          disabled={loading}
          onPageChange={setPage}
          onSizeChange={(n) => {
            setSize(n)
            setPage(1)
          }}
        />
      )}
    </>
  )
}

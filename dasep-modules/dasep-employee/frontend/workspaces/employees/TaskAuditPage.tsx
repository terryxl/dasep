/**
 * 任务审计页（2026-10-30）—— 从任务板每行的「审计」按钮进入，**完全独立**的页面组件。
 *
 * 与「查看」页（TaskDetailPage = 基本信息 + 任务轴/管理动作）分工：
 *   查看 = 这个任务现在什么样、能对它做什么；
 *   审计 = 它**实际跑了什么、花了多少**：token 消耗 / 模型调用链 / 工具调用 / 权限申请与审批。
 *
 * 页面结构：
 *   ① 基本信息（名称 / 状态 / 负责人 / 群聊 / 起止 / token 合计 / 描述）
 *   ② Token 消耗：主任务 + 各子任务逐条（会话数 / 输入 / 输出 / 合计）
 *   ③ 模型调用过程：按任务铺 lane，展开即该任务会话的推理链路（含工具调用汇总）
 *   ④ 权限申请与审批：待处理申请（可直接允许/拒绝）+ 已裁决记录（谁、什么工具、放行还是拒绝）
 *
 * 数据来源：任务/群聊/员工自取；token 走用量账本（`taskTokenUsage`）；
 * 链路走 DSH 会话（`useChatSession`）；审批走 `approvalPending` + `taskTimeline` 的审计事件。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeApprovalWire, TaskTimelineResultWire, TaskUsageWire, TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { endAt, fmtDateTime, groupTasks, startAt, statusOf } from './TaskBoard'
import TaskChainLane from './TaskChainLane'
import styles from './employees.module.scss'

/**
 * token 显示**统一以 k 为单位**（全页一个口径，不再出现裸数字与 M）。
 *
 * < 10k 给两位小数（0.85k / 9.87k），≥ 10k 给一位（121.7k / 1234.6k）——
 * 小值不至于全被抹成 0.xk，大值也不会长到挤爆列宽。精确值挂在单元格 title 上。
 */
export function fmtTok(n: number): string {
  const k = n / 1000
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`
}

/** 审批事件（从审计 `approval/respond` 里解出来的可读形状）。 */
interface ApprovalRecord {
  id: string
  at: number
  /** 审批人（真人 userId）。 */
  by: string
  allow: boolean
  toolName: string
  taskId: string
}

export default function TaskAuditPage({ taskId, taskTitle, rpc, onBack }: {
  /** 目标主任务 id。 */
  taskId: string
  /** 头部展示用（数据到达后以最新 title 为准）。 */
  taskTitle: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  const [task, setTask] = useState<TeamTaskWire | null>(null)
  const [subTasks, setSubTasks] = useState<TeamTaskWire[]>([])
  const [teams, setTeams] = useState<TeamDetail[]>([])
  const [employees, setEmployees] = useState<EmployeeDetail[]>([])
  const [usage, setUsage] = useState<Record<string, TaskUsageWire>>({})
  /** 用量是否已拉回（false 时「没有该 taskId」= 还在读，不能当成「没有会话」）。 */
  const [usageLoaded, setUsageLoaded] = useState(false)
  const [timelines, setTimelines] = useState<Record<string, TaskTimelineResultWire>>({})
  const [pending, setPending] = useState<EmployeeApprovalWire[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  /** 展开的 lane（taskId）；默认全折叠（链路的 snapshot 可能很大，展开才建流）。 */
  const [openLanes, setOpenLanes] = useState<Set<string>>(() => new Set())

  /** 任务本体 + 子任务 + 名册（一次拉齐；审计页只读任务，不提供管理动作）。 */
  const load = useCallback(async () => {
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
        return
      }
      setLoadError(null)
      // 子任务：同群聊里沿 blockedBy 链归到本任务的都算（与任务板同一定义）。
      const siblings = flat.filter((t) => t.teamId === found.teamId)
      const children = groupTasks(siblings).find((g) => g.task.id === found.id)?.children ?? []
      setSubTasks(children)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, taskId])

  useEffect(() => {
    void load()
  }, [load])

  const laneTasks = useMemo(
    () => (task === null ? [] : [task, ...subTasks]),
    [task, subTasks],
  )
  const laneKey = laneTasks.map((t) => t.id).join(',')

  /** 用量 + 审批历史 + 待审批（依赖任务集合，任务集变了才重拉）。 */
  useEffect(() => {
    if (task === null || laneKey === '') return
    let alive = true
    const ids = laneTasks.map((t) => t.id)
    // token 用量（一次问回全部 lane）
    setUsageLoaded(false)
    rpc.taskTokenUsage(ids)
      .then((map) => {
        if (alive) {
          setUsage(map)
          setUsageLoaded(true)
        }
      })
      .catch(() => {
        /* 账本读不到 → token 一栏显示「—」 */
        if (alive) setUsageLoaded(true)
      })
    // 审批历史 + 生命周期事件（按任务各拉一条时间轴）
    Promise.all(ids.map((id) => rpc.taskTimeline(id).catch(() => null)))
      .then((list) => {
        if (!alive) return
        const map: Record<string, TaskTimelineResultWire> = {}
        for (const item of list) {
          if (item !== null) map[item.task.id] = item
        }
        setTimelines(map)
      })
      .catch(() => {
        /* 时间轴不可用 → 审批历史为空 */
      })
    // 待处理授权（群聊维度过滤到本任务集合）
    rpc.approvalPending({ teamId: task.teamId })
      .then((list) => {
        if (!alive) return
        const allow = new Set(ids)
        setPending(list.filter((a) => a.taskId !== null && allow.has(a.taskId)) as EmployeeApprovalWire[])
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // laneKey 是 laneTasks 的稳定指纹
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneKey, rpc])

  const employeeName = (id: string): string => employees.find((e) => e.id === id)?.name ?? id
  const team = teams.find((t) => t.id === (task?.teamId ?? ''))

  /** token 合计（主 + 子，只累加账本里查得到的）。 */
  const totals = useMemo(() => {
    let total = 0
    let input = 0
    let output = 0
    let available = false
    /** 输入/输出分项是否可信（老账本只记 total，分项是 0 而不是「真的 0」）。 */
    let inputAvailable = false
    for (const t of laneTasks) {
      const u = usage[t.id]
      if (u?.available !== true) continue
      total += u.total
      input += u.input
      output += u.output
      if (u.inputAvailable === true) inputAvailable = true
      available = true
    }
    return { total, input, output, available, inputAvailable }
  }, [laneTasks, usage])

  /** 审批历史（所有 lane 的 approval/respond 事件，时间倒序）。 */
  const approvals = useMemo<ApprovalRecord[]>(() => {
    const out: ApprovalRecord[] = []
    for (const t of laneTasks) {
      const tl = timelines[t.id]
      if (tl === undefined) continue
      for (const ev of tl.events) {
        if (ev.action !== 'approval/respond') continue
        let d: Record<string, unknown> = {}
        try {
          d = ev.detailJson === null ? {} : (JSON.parse(ev.detailJson) as Record<string, unknown>)
        } catch {
          /* 非法 detailJson → 只显示时间与审批人 */
        }
        out.push({
          id: ev.id,
          at: ev.created_at,
          by: ev.userId,
          allow: d.allow === true,
          toolName: typeof d.toolName === 'string' ? d.toolName : (ev.target ?? '—'),
          taskId: t.id,
        })
      }
    }
    return out.sort((a, b) => b.at - a.at)
  }, [laneTasks, timelines])

  const decideApproval = async (item: EmployeeApprovalWire, allow: boolean) => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await rpc.approvalRespond(item.id, allow)
      setNotice(
        res.consumed
          ? `已${allow ? '允许' : '拒绝'}：${item.employeeName ?? '员工'} 的 ${item.toolName} 操作`
          : (res.reason ?? '该请求已失效（可能已超时）'),
      )
      const list = await rpc.approvalPending({ teamId: task?.teamId ?? '' }).catch(() => [])
      const allowIds = new Set(laneTasks.map((t) => t.id))
      setPending(list.filter((a) => a.taskId !== null && allowIds.has(a.taskId)) as EmployeeApprovalWire[])
      // 裁决后补一条审批历史（等审计落库有延迟，直接重拉时间轴）
      const ids = laneTasks.map((t) => t.id)
      const refreshed = await Promise.all(ids.map((id) => rpc.taskTimeline(id).catch(() => null)))
      const map: Record<string, TaskTimelineResultWire> = {}
      for (const item2 of refreshed) {
        if (item2 !== null) map[item2.task.id] = item2
      }
      setTimelines(map)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const remainText = (expiresAt: number | undefined, askedAt: number): string => {
    const ms = (expiresAt ?? askedAt + 120_000) - Date.now()
    if (ms <= 0) return '即将超时'
    const min = Math.ceil(ms / 60_000)
    return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`
  }

  const toggleLane = (id: string) => {
    setOpenLanes((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={`${styles.chatHead} ${styles.detailHead}`}>
        <button type="button" className={styles.detailBackBtn} onClick={onBack}>← 返回</button>
        <div className={styles.detailHeadText}>
          <span className={styles.detailHeadKicker}>任务审计</span>
          <span className={styles.detailHeadTitle}>{(task?.title ?? taskTitle) || '未命名任务'}</span>
        </div>
        {totals.available && (
          <div className={styles.headActions}>
            <span className={styles.auditTotalPill} title="主任务 + 各子任务的会话累计（供应商上报的精确 token）">
              合计 {fmtTok(totals.total)} tok
            </span>
          </div>
        )}
      </div>

      <div className={styles.detailScroll}>
        {loadError !== null && <div className={styles.chatError}>{loadError}</div>}
        {notice !== null && <div className={styles.chatHint}>{notice}</div>}

        {task !== null && (
          <>
            {/* ── ① 基本信息 ── */}
            <div className={styles.detailCard}>
              <div className={styles.detailTitleRow}>
                <span className={styles.detailTitle}>{task.title}</span>
                <span className={statusOf(task).cls} title={statusOf(task).tip}>{statusOf(task).label}</span>
              </div>
              <div className={styles.detailGrid}>
                <span className={styles.detailKey}>负责人</span>
                <span>
                  {task.ownerId !== null
                    ? employeeName(task.ownerId)
                    : (team?.leadName != null ? `${team.leadName}（调度者 Lead）` : '未指派')}
                </span>
                <span className={styles.detailKey}>所属群聊</span>
                <span>{team?.name ?? task.teamId}</span>
                <span className={styles.detailKey}>开始时间</span>
                <span>{fmtDateTime(startAt(task))}</span>
                <span className={styles.detailKey}>结束时间</span>
                <span>{endAt(task) === null ? '—' : fmtDateTime(endAt(task)!)}</span>
                <span className={styles.detailKey}>token消耗</span>
                <span title={totals.available ? `${totals.total.toLocaleString()} tok（精确值）` : undefined}>
                  {totals.available ? `${fmtTok(totals.total)} tok` : '—'}
                  <span className={styles.detailSub}>
                    {subTasks.length === 0 ? '（本任务自身）' : `（含 ${subTasks.length} 个子任务）`}
                  </span>
                </span>
                <span className={styles.detailKey}>任务描述</span>
                {/* 描述与其他字段同款样式（不加特殊卡片/缩进）；没有描述就留空，不显示占位横线。 */}
                <span>{task.description ?? ''}</span>
              </div>
            </div>

            {/* ── ② Token 消耗（按任务分解） ── */}
            <div className={styles.detailSectionHead}>
              <span className={styles.detailSectionTitle}>Token 消耗</span>
              <span className={styles.detailSectionHint}>
                按任务会话累计（供应商上报值；单位 k，未命中账本的显示「—」）
              </span>
            </div>
            <div className={styles.auditTokenList}>
              <div className={`${styles.auditTokenRow} ${styles.auditTokenHead}`}>
                <span className={styles.auditTokenName}>任务</span>
                <span className={styles.auditTokenMeta}>会话数</span>
                <span className={styles.auditTokenNum} title="单位 k（1k = 1000 token）；悬停单元格看精确值">输入/k</span>
                <span className={styles.auditTokenNum} title="单位 k（1k = 1000 token）；悬停单元格看精确值">输出/k</span>
                <span className={styles.auditTokenNum} title="单位 k（1k = 1000 token）；悬停单元格看精确值">合计/k</span>
              </div>
              {laneTasks.map((t) => {
                const u = usage[t.id]
                const isMain = t.id === task.id
                return (
                  <div key={t.id} className={styles.auditTokenRow}>
                    <span className={styles.auditTokenName} title={t.title}>
                      {isMain ? t.title : `↳ ${t.title}`}
                    </span>
                    <span className={styles.auditTokenMeta}>{u === undefined ? (usageLoaded ? '0' : '…') : u.sessions.length}</span>
                    <span className={styles.auditTokenNum} title={u?.inputAvailable === true ? `${u.input.toLocaleString()} tok` : '老账本按会话只记了合计，输入分项缺失'}>
                      {u?.inputAvailable === true ? fmtTok(u.input) : '—'}
                    </span>
                    <span className={styles.auditTokenNum} title={u?.inputAvailable === true ? `${u.output.toLocaleString()} tok` : '老账本按会话只记了合计，输出分项缺失'}>
                      {u?.inputAvailable === true ? fmtTok(u.output) : '—'}
                    </span>
                    <span className={styles.auditTokenNum} title={u?.available === true ? `${u.total.toLocaleString()} tok` : undefined}>
                      {u?.available === true ? fmtTok(u.total) : '—'}
                    </span>
                  </div>
                )
              })}
              <div className={`${styles.auditTokenRow} ${styles.auditTokenTotal}`}>
                <span className={styles.auditTokenName}>合计</span>
                <span className={styles.auditTokenMeta}>
                  {laneTasks.reduce((n, t) => n + (usage[t.id]?.sessions.length ?? 0), 0)}
                </span>
                <span className={styles.auditTokenNum} title={totals.inputAvailable ? `${totals.input.toLocaleString()} tok` : '老账本按会话只记了合计，输入分项缺失'}>
                  {totals.inputAvailable ? fmtTok(totals.input) : '—'}
                </span>
                <span className={styles.auditTokenNum} title={totals.inputAvailable ? `${totals.output.toLocaleString()} tok` : '老账本按会话只记了合计，输出分项缺失'}>
                  {totals.inputAvailable ? fmtTok(totals.output) : '—'}
                </span>
                <span className={styles.auditTokenNum} title={totals.available ? `${totals.total.toLocaleString()} tok` : undefined}>
                  {totals.available ? fmtTok(totals.total) : '—'}
                </span>
              </div>
            </div>

            {/* ── ③ 模型调用过程（按任务 lane；展开 = 该任务会话的推理链路） ── */}
            <div className={styles.detailSectionHead}>
              <span className={styles.detailSectionTitle}>模型调用过程</span>
              <span className={styles.detailSectionHint}>展开即该任务会话的推理链路（模型调用 / 工具调用 / 请求底座）</span>
            </div>
            <div className={styles.timelineWrap}>
              {laneTasks.map((t) => {
                const u = usage[t.id]
                const open = openLanes.has(t.id)
                const sessionId = u?.sessions[0]
                const isMain = t.id === task.id
                return (
                  <div key={t.id} className={isMain ? `${styles.timelineLane} ${styles.timelineLaneMain}` : styles.timelineLane}>
                    <div
                      className={styles.chainLaneHead}
                      role="button"
                      tabIndex={0}
                      title={open ? '收起调用过程' : '展开调用过程'}
                      onClick={() => toggleLane(t.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') toggleLane(t.id)
                      }}
                    >
                      <span className={styles.taskChevron} aria-hidden="true">{open ? '▾' : '▸'}</span>
                      <span className={styles.timelineLaneTitle}>{isMain ? t.title : `↳ ${t.title}`}</span>
                      <span className={statusOf(t).cls} title={statusOf(t).tip}>{statusOf(t).label}</span>
                      <span className={styles.chainLaneMeta}>
                        {u === undefined
                          ? (usageLoaded ? '无会话（未派发过）' : '用量读取中…')
                          : `${u.available ? `${fmtTok(u.total)} tok` : '无用量记录'} · ${u.sessions.length} 条会话`}
                      </span>
                      <span className={styles.timelineLaneTime}>
                        {fmtDateTime(startAt(t))} → {endAt(t) === null ? '进行中' : fmtDateTime(endAt(t)!)}
                      </span>
                    </div>
                    {open && (
                      sessionId === undefined ? (
                        <div className={styles.timelineEmpty}>
                          该任务还没有会话（未被认领/派发过），因此没有模型调用过程。
                        </div>
                      ) : (
                        <TaskChainLane key={sessionId} sessionId={sessionId} />
                      )
                    )}
                  </div>
                )
              })}
            </div>

            {/* ── ④ 权限申请与审批 ── */}
            <div className={styles.detailSectionHead}>
              <span className={styles.detailSectionTitle}>权限申请与审批</span>
              <span className={styles.detailSectionHint}>
                待处理的申请可直接裁决；已裁决记录含审批人
              </span>
            </div>
            <div className={styles.timelineWrap}>
              <div className={styles.timelineLane}>
                {pending.length === 0 && approvals.length === 0 && (
                  <div className={styles.timelineEmpty}>该任务没有权限申请与审批记录。</div>
                )}
                {pending.map((a) => (
                  <div key={a.id} className={styles.timelineEvent}>
                    <span className={styles.timelineTime}>待处理</span>
                    <span className={styles.timelineLabel}>
                      ⚠ 申请权限：{a.toolName}{a.escalation ? '（提权·高危）' : ''}
                    </span>
                    <span className={styles.timelineDetail}>
                      {a.employeeName ?? '员工'} · 剩余 {remainText(a.expiresAt, a.askedAt)} ·{' '}
                      {a.reason.length > 80 ? `${a.reason.slice(0, 80)}…` : a.reason}
                    </span>
                    <span className={styles.timelineOps}>
                      <button type="button" className={styles.chatSend} disabled={busy} onClick={() => void decideApproval(a, true)}>
                        允许
                      </button>
                      <button type="button" className={styles.teamRemoveMember} disabled={busy} onClick={() => void decideApproval(a, false)}>
                        拒绝
                      </button>
                    </span>
                  </div>
                ))}
                {approvals.map((r) => (
                  <div key={r.id} className={styles.timelineEvent}>
                    <span className={styles.timelineTime}>{fmtDateTime(r.at)}</span>
                    <span className={styles.timelineLabel}>{r.allow ? '审批：允许' : '审批：拒绝'}</span>
                    <span className={styles.timelineDetail}>
                      {r.toolName} · 审批人 {r.by}
                      {r.taskId !== taskId ? ` ·（子任务 ${laneTasks.find((t) => t.id === r.taskId)?.title ?? r.taskId}）` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    </aside>
  )
}

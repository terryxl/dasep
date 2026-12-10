/**
 * 任务板列表页（2026-10-30 改版）—— 完全独立的页面组件：
 *
 *   自己拉数据（teamList / employeeList / 全团队 taskList），不依赖外部传入；
 *   由 Employees.tsx 顶层切换挂载（列表 / 发布 / 查看 / 产物四个互不嵌套的独立页）。
 *
 * 页面结构：
 *   头部行：📌 任务板（左）· 两个 tab **居中嵌在标题行**（进行中 / 历史）· 右上角「发布任务」
 *   搜索行：标题搜索输入框 + 群聊/数字员工下拉（两个控件等宽，纯控件不带文本标签）
 *   列表：  两级（主任务默认折叠，▸ 展开子任务）+ 分页（默认 10 条/页）—— TaskBoard 渲染
 *
 * 跳转全部走页面导航回调（无弹窗）：发布 → onOpenPublish；查看 → onOpenView；
 * 产物 → onOpenArtifacts；对话 → onOpenTaskChat（任务会话覆盖在本页之上）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { MailboxDeadLetterWire, RoutineWire, TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import TaskBoard from './TaskBoard'
import styles from './employees.module.scss'

export default function TaskBoardPanel({ rpc, initialTarget, initialTab, onOpenTaskChat, onOpenPublish, onOpenHistoryArtifacts, onOpenView, onOpenArtifacts, onOpenAudit, onOpenRoutine, onPendingReviewCount, onPendingDispatchCount }: {
  rpc: EmployeeRpc
  /** 初始过滤目标（'team:<id>' / 'emp:<id>' / ''；员工/团队菜单「任务列表」跳入时带上）。 */
  initialTarget?: string
  /**
   * 挂载时的默认 tab。侧栏入口带角标点进来时给 `'review'` —— 有活等点头就直接落到那页，
   * 不用人再自己找 tab。只在挂载时生效（页内切换由本组件自己管）。
   */
  initialTab?: 'active' | 'dispatch' | 'ask' | 'review' | 'history' | 'dlq'
  /** S37：从任务行打开「每任务独立会话」（覆盖在本页之上）。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
  /** 头部「发布任务」→ 独立发布页。 */
  onOpenPublish: () => void
  /** 头部「历史产物」（发布任务左侧）→ 按当前筛选目标打开历史产物页。 */
  onOpenHistoryArtifacts: (target: string, name: string) => void
  /** 主任务「查看」→ 独立查看页（基本信息 + 任务轴）。 */
  onOpenView: (taskId: string, taskTitle: string) => void
  /** 「产物」→ 独立产物页（主/子任务都有）。 */
  onOpenArtifacts: (taskId: string, taskTitle: string) => void
  /** 「审计」→ 独立审计页（token 消耗 / 模型调用链 / 工具调用 / 权限审批）。 */
  onOpenAudit: (taskId: string, taskTitle: string) => void
  /** 「职责」→ 常驻职责列表页，按任务负责人预筛（负责人名下有职责才显示该按钮）。 */
  onOpenRoutine?: (employeeId: string) => void
  /**
   * 待验收条数回传（侧栏角标用）。这里算出来比父级再打一次接口准：
   * 人点完「通过」后本页会 `loadTasks()`，回调立刻把数字带上去，不用等 60s 轮询。
   */
  onPendingReviewCount?: (count: number) => void
  /** 待派发条数回传（同上：点完批准/驳回立刻更新角标，不等 60s 轮询）。 */
  onPendingDispatchCount?: (count: number) => void
}) {
  /** 当前 tab：进行中 / 待派发 / 待答复 / 待验收 / 历史 / 投递失败（tab 嵌在头部标题行居中）。 */
  const [tab, setTab] = useState<'active' | 'dispatch' | 'ask' | 'review' | 'history' | 'dlq'>(initialTab ?? 'active')
  // 搜索（无文本标签，纯控件）：标题关键字 + 群聊/数字员工
  const [keyword, setKeyword] = useState('')
  /** 'team:<id>' / 'emp:<id>' / ''（全部）。 */
  const [target, setTarget] = useState(initialTarget ?? '')

  // 「任务列表」跳入时同步过滤目标（页面已挂着也能换目标）
  useEffect(() => {
    if (initialTarget !== undefined) setTarget(initialTarget)
  }, [initialTarget])

  // ── 基础数据全部自取：团队 / 员工 / 全团队任务（一次拉回，前端过滤） ──
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [allTasks, setAllTasks] = useState<TeamTaskWire[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  /**
   * 投递失败（死信）：2026-12-09 提升到这里 —— tab 角标与列表共用同一份数据，
   * 不再只挂在「进行中」tab 顶部那条横幅里。60s 低频轮询（死信是偶发事件）。
   */
  const [deadLetters, setDeadLetters] = useState<MailboxDeadLetterWire[]>([])
  const loadDeadLetters = useCallback(async () => {
    try {
      setDeadLetters(await rpc.mailboxDeadLetters({ limit: 50 }))
    } catch {
      /* 死信区降级为空，不影响任务列表 */
    }
  }, [rpc])
  useEffect(() => {
    void loadDeadLetters()
    const timer = setInterval(() => { void loadDeadLetters() }, 60000)
    return () => clearInterval(timer)
  }, [loadDeadLetters])

  const loadTeams = useCallback(async () => {
    try {
      setTeams(await rpc.teamList())
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
      setTeams([])
    }
  }, [rpc])

  const loadEmployees = useCallback(async () => {
    try {
      setEmployees(await rpc.employeeList())
    } catch {
      setEmployees([]) // 员工清单拉不到不阻塞任务板（负责人列回落显示 id）
    }
  }, [rpc])

  const loadTasks = useCallback(async () => {
    setLoadError(null)
    try {
      const list = await rpc.teamList()
      // P1-2：单次批量拉取（后端 IN 查询）替代「按团队数扇出」；无团队时直接给空数组。
      const all = list.length === 0
        ? []
        : await rpc.taskListByTeams(list.map((t) => t.id)).catch(() => [] as TeamTaskWire[])
      setAllTasks(all)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
      setAllTasks([])
    }
  }, [rpc])

  /**
   * 常驻职责清单（2026-11-30）：任务行「职责」按钮 + 删除任务时「连带删除职责」勾选都用它。
   * 职责表挂在 employee_id 下、与任务无外键关联，所以用全量 routineList 反查负责人；
   * 保留明细（含 id/name）而不只是 ownerId 集合——删除时要按 id 逐条调 routineRemove。
   * 只读、失败静默（按钮不出现、勾选框不显示即可，不阻塞任务板）。挂载拉一次，不做高频轮询。
   */
  const [routines, setRoutines] = useState<RoutineWire[]>([])
  const loadRoutines = useCallback(async () => {
    try {
      setRoutines(await rpc.routineList())
    } catch {
      /* 职责清单是增强信息：拉不到就不显示「职责」按钮/勾选框，不影响任务板 */
    }
  }, [rpc])
  useEffect(() => {
    void loadRoutines()
  }, [loadRoutines])

  useEffect(() => {
    void loadTeams()
    void loadEmployees()
    void loadTasks()
  }, [loadTeams, loadEmployees, loadTasks])

  // P2-5：任务板列表 15s 轮询（AI 改了状态，真人不用手动刷新也能看到；配合 P1-2 批量接口每轮仅 1 次调用）。
  useEffect(() => {
    const timer = setInterval(() => {
      void loadTasks()
    }, 15000)
    return () => clearInterval(timer)
  }, [loadTasks])

  // ── 搜索 + tab 过滤（前端本地，量级小） ──
  const filtered = useMemo(() => {
    let list = allTasks ?? []
    const kw = keyword.trim().toLowerCase()
    if (kw !== '') list = list.filter((t) => t.title.toLowerCase().includes(kw))
    if (target.startsWith('team:')) list = list.filter((t) => t.teamId === target.slice(5))
    else if (target.startsWith('emp:')) list = list.filter((t) => t.ownerId === target.slice(4))
    // 待派发 = status 仍是 pending + dispatch_state='proposed'（Lead 提了草案，等人点头）。
    if (tab === 'dispatch') return list.filter((t) => t.dispatchState === 'proposed')
    // 2026-11-07 终态分离：历史 tab 收全部终态（真完成 / 叫停 / 死信），
    // 但各自有独立 phase 标签，不会把「放弃」显示成「已完成」。
    if (tab === 'history') return list.filter((t) => t.status === 'completed' || t.status === 'cancelled' || t.status === 'dead_letter' || t.cancelledAt !== null)
    // 待验收 = status 仍是 in_progress + review_state='submitted'（不是第 4 种 status）。
    if (tab === 'review') return list.filter((t) => t.reviewState === 'submitted')
    // 待答复 = in_progress + ask_state='waiting'（员工卡住、SLA 已暂停）。
    // 只有这部分才需要「有人开口」，所以单开一个 tab，不与「进行中」混在一起。
    if (tab === 'ask') return list.filter((t) => t.askState === 'waiting')
    // 进行中：把还没点头的草案挡在外面 —— 它既没开工也不该被当成「在做」。
    return list.filter((t) =>
      t.status !== 'completed' && t.status !== 'cancelled' && t.status !== 'dead_letter' &&
      t.cancelledAt === null && t.dispatchState !== 'proposed')
  }, [allTasks, keyword, target, tab])

  /** 待验收总数（**不受搜索/目标/当前 tab 影响**：角标的意义是「总共还有多少等我点头」）。 */
  const pendingReviewTotal = useMemo(
    () => (allTasks ?? []).filter((t) => t.reviewState === 'submitted' && t.cancelledAt === null).length,
    [allTasks],
  )
  useEffect(() => {
    // 首载（allTasks === null）先不回调：否则会把 0 推给侧栏角标，让它闪一下「没有」再变回真实数字。
    if (allTasks === null) return
    onPendingReviewCount?.(pendingReviewTotal)
  }, [allTasks, pendingReviewTotal, onPendingReviewCount])

  /** 待派发总数（同口径：不随筛选变化）。 */
  const pendingDispatchTotal = useMemo(
    () => (allTasks ?? []).filter((t) => t.dispatchState === 'proposed' && t.cancelledAt === null).length,
    [allTasks],
  )
  useEffect(() => {
    if (allTasks === null) return
    onPendingDispatchCount?.(pendingDispatchTotal)
  }, [allTasks, pendingDispatchTotal, onPendingDispatchCount])

  /**
   * 等待答复总数（同口径：不随筛选变化）。
   *
   * 这里**不过滤 askedTo**：tab 是「谁在等」的完整清单（Lead 待答的也算，人是团队负责人，
   * 看得见全部更有用）；而侧栏角标只数「等真人」的那些（见 Employees 里 pendingAsk 的注释）。
   */
  const pendingAskTotal = useMemo(
    () => (allTasks ?? []).filter((t) => t.askState === 'waiting' && t.cancelledAt === null).length,
    [allTasks],
  )

  /** 历史产物头部的筛选对象名（与下拉当前值同源；目标被删则回落 id 片段）。 */
  const historyTargetName = (value: string): string => {
    if (value.startsWith('team:')) {
      const id = value.slice(5)
      return teams?.find((t) => t.id === id)?.name ?? id.slice(0, 8)
    }
    if (value.startsWith('emp:')) {
      const id = value.slice(4)
      return employees?.find((e) => e.id === id)?.name ?? id.slice(0, 8)
    }
    return '全部群聊与员工'
  }

  const panelCls = [styles.chatPanel, styles.pagePanel].join(' ')

  return (
    <aside className={panelCls}>
      {/* 头部行：标题（左）+ 两个 tab（居中）+ 发布任务（右） */}
      <div className={`${styles.chatHead} ${styles.boardHead}`}>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['layers']}</span>
        <span className={styles.boardTitle}>任务板</span>
        <div className={styles.boardTabsCenter}>
          <button
            type="button"
            className={tab === 'active' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('active')}
            title="还没结束的活：进行中（员工在干）、待认领（没人接）、返工中（打回后重做）。已交付等人点头的在「待验收」，没人点头的草案在「待派发」。"
          >
            进行中任务
          </button>
          <button
            type="button"
            className={tab === 'dispatch' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('dispatch')}
            title="Lead 拆分出来、等你点头才开工的任务：批准即叫醒负责人，驳回要写原因"
          >
            待派发{pendingDispatchTotal > 0 ? ` ${pendingDispatchTotal}` : ''}
          </button>
          <button
            type="button"
            className={tab === 'ask' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('ask')}
            title="员工卡住、发起求助后任务会挂起（SLA 暂停）：点进去答一句，他就能继续"
          >
            待答复{pendingAskTotal > 0 ? ` ${pendingAskTotal}` : ''}
          </button>
          <button
            type="button"
            className={tab === 'review' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('review')}            title="员工已交付、等你点头的任务：通过才结算并解锁后继任务，打回必须写原因"
          >
            待验收{pendingReviewTotal > 0 ? ` ${pendingReviewTotal}` : ''}
          </button>
          <button
            type="button"
            className={tab === 'history' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('history')}
            title="已结束的活：已完成（真完成）、已叫停（真人主动停）、已转死信（自动重试耗尽，需人工介入）。每种各有独立状态标签，不会把叫停/死信说成完成。"
          >
            历史任务
          </button>
          <button
            type="button"
            className={tab === 'dlq' ? `${styles.chatTab} ${styles.chatTabActive}` : styles.chatTab}
            onClick={() => setTab('dlq')}
            title="投递给员工失败、重试已耗尽的消息：展开看详情，决定重投还是归档"
          >
            投递失败{deadLetters.length > 0 ? ` ${deadLetters.length}` : ''}
          </button>
        </div>
        <div className={styles.headActions}>
          <button
            type="button"
            className={styles.headGhost}
            title={`历史产物：查看${target.startsWith('team:') ? '该群' : target.startsWith('emp:') ? '该员工' : '全部群聊与员工'}工作空间里的全部历史文件（任务删库后仍保留），按修改时间倒序`}
            onClick={() => onOpenHistoryArtifacts(target, historyTargetName(target))}
          >
            历史产物
          </button>
          <button type="button" className={styles.pubHeadBtn} title="发布一条任务并派发给员工（与聊天窗口 @指派同链路）" onClick={onOpenPublish}>
            ＋ 发布任务
          </button>
        </div>
      </div>

      {/* 搜索行（纯控件）：标题搜索 + 群聊/数字员工（等宽） */}
      <div className={styles.boardToolbar}>
        <input
          className={styles.boardSearchInput}
          value={keyword}
          placeholder="搜索任务标题…"
          onChange={(e) => setKeyword(e.target.value)}
        />
        <select
          className={styles.boardTargetSelect}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          aria-label="按团队或数字员工筛选"
        >
          <option value="">全部团队 / 员工</option>
          <optgroup label="群聊">
            {(teams ?? []).map((t) => (
              <option key={t.id} value={`team:${t.id}`}>{t.name}</option>
            ))}
          </optgroup>
          <optgroup label="数字员工">
            {(employees ?? []).filter((e) => e.status === 'active').map((e) => (
              <option key={e.id} value={`emp:${e.id}`}>{e.name}</option>
            ))}
          </optgroup>
        </select>
      </div>

      {loadError !== null && <div className={styles.chatError}>{loadError}</div>}
      {teams !== null && teams.length === 0 && <div className={styles.chatHint}>还没有团队——先创建团队，再发布任务。</div>}

      <div className={styles.teamBody}>
        <TaskBoard
          tasks={filtered}
          loading={allTasks === null}
          tab={tab}
          deadLetters={deadLetters}
          onDeadLettersChanged={() => void loadDeadLetters()}
          employees={employees ?? []}
          teams={teams ?? []}
          rpc={rpc}
          teamIds={(teams ?? []).map((t) => t.id)}
          onOpenTaskChat={onOpenTaskChat}
          onViewTask={onOpenView}
          onTaskArtifacts={onOpenArtifacts}
          onTaskAudit={onOpenAudit}
          onOpenRoutine={onOpenRoutine}
          routines={routines}
          onRoutinesChanged={() => void loadRoutines()}
          onChanged={() => void loadTasks()}
        />
      </div>
    </aside>
  )
}

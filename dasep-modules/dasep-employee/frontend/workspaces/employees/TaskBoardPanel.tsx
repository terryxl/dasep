/**
 * 任务板列表页（2026-10-30 改版）—— 完全独立的页面组件：
 *
 *   自己拉数据（teamList / employeeList / 全团队 taskList），不依赖外部传入；
 *   由 Employees.tsx 顶层切换挂载（列表 / 发布 / 查看 / 产物四个互不嵌套的独立页）。
 *
 * 页面结构：
 *   头部行：📌 任务板（左）· 两个 tab **居中嵌在标题行**（进行中 / 历史）· 右上角「发布任务」
 *   搜索行：标题搜索输入框 + 团队/数字员工下拉（两个控件等宽，纯控件不带文本标签）
 *   列表：  两级（主任务默认折叠，▸ 展开子任务）+ 分页（默认 10 条/页）—— TaskBoard 渲染
 *
 * 跳转全部走页面导航回调（无弹窗）：发布 → onOpenPublish；查看 → onOpenView；
 * 产物 → onOpenArtifacts；对话 → onOpenTaskChat（任务会话覆盖在本页之上）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import TaskBoard from './TaskBoard'
import styles from './employees.module.scss'

export default function TaskBoardPanel({ rpc, initialTarget, onOpenTaskChat, onOpenPublish, onOpenView, onOpenArtifacts, onOpenAudit }: {
  rpc: EmployeeRpc
  /** 初始过滤目标（'team:<id>' / 'emp:<id>' / ''；员工/团队菜单「任务列表」跳入时带上）。 */
  initialTarget?: string
  /** S37：从任务行打开「每任务独立会话」（覆盖在本页之上）。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
  /** 头部「发布任务」→ 独立发布页。 */
  onOpenPublish: () => void
  /** 主任务「查看」→ 独立查看页（基本信息 + 任务轴）。 */
  onOpenView: (taskId: string, taskTitle: string) => void
  /** 「产物」→ 独立产物页（主/子任务都有）。 */
  onOpenArtifacts: (taskId: string, taskTitle: string) => void
  /** 「审计」→ 独立审计页（token 消耗 / 模型调用链 / 工具调用 / 权限审批）。 */
  onOpenAudit: (taskId: string, taskTitle: string) => void
}) {
  /** 当前 tab：进行中 / 历史（tab 按钮嵌在头部标题行居中）。 */
  const [tab, setTab] = useState<'active' | 'history'>('active')
  // 搜索（无文本标签，纯控件）：标题关键字 + 团队/数字员工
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
    return list.filter((t) => (tab === 'history' ? t.status === 'completed' : t.status !== 'completed'))
  }, [allTasks, keyword, target, tab])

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
        <div className={styles.headActions}>
          <button type="button" className={styles.pubHeadBtn} title="发布一条任务并派发给员工（与聊天窗口 @指派同链路）" onClick={onOpenPublish}>
            ＋ 发布任务
          </button>
        </div>
      </div>

      {/* 搜索行（纯控件）：标题搜索 + 团队/数字员工（等宽） */}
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
          <optgroup label="团队">
            {(teams ?? []).map((t) => (
              <option key={t.id} value={`team:${t.id}`}>{t.name}</option>
            ))}
          </optgroup>
          <optgroup label="数字员工">
            {(employees ?? []).map((e) => (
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
          employees={employees ?? []}
          teams={teams ?? []}
          rpc={rpc}
          teamIds={(teams ?? []).map((t) => t.id)}
          onOpenTaskChat={onOpenTaskChat}
          onViewTask={onOpenView}
          onTaskArtifacts={onOpenArtifacts}
          onTaskAudit={onOpenAudit}
          onChanged={() => void loadTasks()}
        />
      </div>
    </aside>
  )
}

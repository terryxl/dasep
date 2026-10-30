/**
 * 任务板（2026-10-30 改版）—— 右侧独立页。
 *
 * 页面结构：
 *   头部行：📌 任务板（左）· 两个 tab **居中嵌在标题行**（进行中 / 历史）· 右上角「发布任务」
 *   搜索行：标题搜索输入框 + 团队/数字员工下拉（纯控件，不带文本标签）
 *   列表：  两级（主任务/子任务）+ 分页（默认 10 条/页）—— TaskBoard 渲染
 *
 * 改版要点：
 *   - 任务不再限定单团队：一次拉回**全部团队**的任务，搜索/过滤全在前端做
 *     （团队量小，照全域数映 localQuery 的口径）；「团队/数字员工」下拉既是过滤器也是入口。
 *   - 「团队任务：目标规划…」提示行已去掉（产品口径）。
 *   - 发布任务 → 跳转独立发布页（TaskPublishPage）；查看 → TaskDetailPage；产物 → TaskArtifactsPage。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { TeamTaskWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import TaskBoard from './TaskBoard'
import TaskPublishPage from './TaskPublishPage'
import TaskDetailPage from './TaskDetailPage'
import TaskArtifactsPage from './TaskArtifactsPage'
import { groupTasks } from './TaskBoard'
import styles from './employees.module.scss'

type BoardView = 'board' | 'publish' | 'view' | 'artifacts'

export default function TaskBoardPanel({ teams, employees, rpc, onOpenTaskChat }: {
  teams: TeamDetail[]
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** S37：从任务行打开「每任务独立会话」。 */
  onOpenTaskChat?: (employeeId: string, taskId: string) => void
}) {
  /** 当前视图：列表 / 发布页 / 查看页 / 产物页（后三者各自有「← 返回」）。 */
  const [view, setView] = useState<BoardView>('board')
  /** 查看 / 产物页的目标任务 id。 */
  const [viewTaskId, setViewTaskId] = useState<string>('')
  /** 当前 tab：进行中 / 历史（tab 按钮嵌在头部标题行居中）。 */
  const [tab, setTab] = useState<'active' | 'history'>('active')
  // 搜索（无文本标签，纯控件）：标题关键字 + 团队/数字员工
  const [keyword, setKeyword] = useState('')
  /** 'team:<id>' / 'emp:<id>' / ''（全部）。 */
  const [target, setTarget] = useState('')
  // 全团队任务（一次拉回，前端过滤）
  const [allTasks, setAllTasks] = useState<TeamTaskWire[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** 发布成功后的回执（列表页顶部展示一条）。 */
  const [notice, setNotice] = useState<string | null>(null)

  const teamIds = useMemo(() => teams.map((t) => t.id), [teams])

  const loadTasks = useCallback(async () => {
    setLoadError(null)
    try {
      const all = await Promise.all(
        teamIds.map((id) => rpc.taskList(id).catch(() => [] as TeamTaskWire[])),
      )
      setAllTasks(all.flat())
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
      setAllTasks([])
    }
  }, [rpc, teamIds])

  useEffect(() => {
    void loadTasks()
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

  /** 查看 / 产物页目标任务 + 其子任务（blockedBy 链归组）。 */
  const viewTask = useMemo(
    () => (allTasks ?? []).find((t) => t.id === viewTaskId) ?? null,
    [allTasks, viewTaskId],
  )
  const viewChildren = useMemo(() => {
    if (viewTask === null) return []
    const siblings = (allTasks ?? []).filter((t) => t.teamId === viewTask.teamId)
    return groupTasks(siblings).find((g) => g.task.id === viewTask.id)?.children ?? []
  }, [allTasks, viewTask])

  const refresh = () => {
    void loadTasks()
  }

  const onPublished = (message: string) => {
    setNotice(message)
    setView('board')
    refresh()
  }

  const panelCls = [styles.chatPanel, styles.pagePanel].join(' ')

  return (
    <aside className={panelCls}>
      {view === 'publish' && (
        <TaskPublishPage teams={teams} employees={employees} rpc={rpc} onBack={() => setView('board')} onPublished={onPublished} />
      )}
      {view === 'view' && viewTask !== null && (
        <TaskDetailPage
          task={viewTask}
          subTasks={viewChildren}
          employees={employees}
          teams={teams}
          rpc={rpc}
          onBack={() => setView('board')}
          onChanged={refresh}
          onOpenTaskChat={(employeeId, taskId) => onOpenTaskChat?.(employeeId, taskId)}
          onTaskArtifacts={(taskId) => {
            setViewTaskId(taskId)
            setView('artifacts')
          }}
        />
      )}
      {view === 'artifacts' && (
        <TaskArtifactsPage
          taskId={viewTaskId}
          taskTitle={(allTasks ?? []).find((t) => t.id === viewTaskId)?.title ?? ''}
          rpc={rpc}
          onBack={() => setView(viewTask !== null ? 'view' : 'board')}
        />
      )}
      {view === 'board' && (
        <>
          {/* 头部行：标题（左）+ 两个 tab（居中）+ 发布任务（右） */}
          <div className={`${styles.chatHead} ${styles.boardHead}`}>
            <span className={styles.chatAvatar} aria-hidden="true">📌</span>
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
              <button type="button" className={styles.pubHeadBtn} title="发布一条任务并派发给员工（与聊天窗口 @指派同链路）" onClick={() => setView('publish')}>
                ＋ 发布任务
              </button>
            </div>
          </div>

          {/* 搜索行（纯控件）：标题搜索 + 团队/数字员工 */}
          <div className={styles.boardToolbar}>
            <input
              className={styles.dialogInput}
              value={keyword}
              placeholder="搜索任务标题…"
              onChange={(e) => setKeyword(e.target.value)}
            />
            <select
              className={styles.dialogInput}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              aria-label="按团队或数字员工筛选"
            >
              <option value="">全部团队 / 员工</option>
              <optgroup label="团队">
                {teams.map((t) => (
                  <option key={t.id} value={`team:${t.id}`}>{t.name}</option>
                ))}
              </optgroup>
              <optgroup label="数字员工">
                {employees.map((e) => (
                  <option key={e.id} value={`emp:${e.id}`}>{e.name}</option>
                ))}
              </optgroup>
            </select>
          </div>

          {notice !== null && <div className={styles.chatHint}>{notice}</div>}
          {loadError !== null && <div className={styles.chatError}>{loadError}</div>}
          {teams.length === 0 && <div className={styles.chatHint}>还没有团队——先创建团队，再发布任务。</div>}

          <div className={styles.teamBody}>
            <TaskBoard
              tasks={filtered}
              loading={allTasks === null}
              tab={tab}
              employees={employees}
              teams={teams}
              rpc={rpc}
              teamIds={teamIds}
              onOpenTaskChat={onOpenTaskChat}
              onViewTask={(taskId) => {
                setViewTaskId(taskId)
                setView('view')
              }}
              onTaskArtifacts={(taskId) => {
                setViewTaskId(taskId)
                setView('artifacts')
              }}
              onChanged={refresh}
            />
          </div>
        </>
      )}
    </aside>
  )
}

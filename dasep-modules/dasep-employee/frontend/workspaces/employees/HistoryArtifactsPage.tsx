/**
 * 历史产物页 ——「就地树形展开」版（2026-12-08 用户口径）。
 *
 * 与 `TaskArtifactsPage`（列表「产物」按钮 → 任务对应单聊/群工作空间）**完全分开**：
 * 那个页面一字不改，本页只服务任务板头部「历史产物」/ 群聊「…→历史产物」入口。
 *
 * ## 交互口径（2026-12-08 定稿，替代 12-07 的逐页下钻）
 *  1. 工作空间列表里每一行就是一棵树的根：**点标题或前面的文件夹图标**，在当前页
 *     就地展开下一级（再点收起），不切页、不弹窗、不换分屏目标。
 *  2. 文件夹行**鼠标移上去**在行尾显示「在文件夹中打开」图标（资源管理器打开），
 *     与「展开」是两个独立入口，互不抢点击。
 *  3. 文件夹行显示其**直接子文件数 / 直接子文件夹数**；数字来自 `fs/listLocalDir`
 *     宿主结果（含空目录），工作空间根节点用扫描结果聚合兜底。
 *  4. 点文件 → 右侧分屏预览（沿用旧口径）。
 *
 * ## 数据来源（两条路，主 + 兜底）
 *  - 主：`dasep/fs/listLocalDir`（壳 host 已有能力，分屏「工作目录」视图在用）列**真实**
 *    直接子项，含**空目录**；2026-12-08 起宿主顺带返回每个子目录的子项数量。
 *    零后端业务改动、不用重启 DSH 业务插件（宿主工具本身在 DSH 进程）。
 *  - 兜底：host 方法不可用（浏览器预览 / 老壳）时用全量文件在前端聚合；只显示数量，
 *    绝不白屏。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { ChatPaneIconSplit, ICONS, SplitLayout, splitCss, useSplitWorkspace } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { TaskArtifactsResultWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { listArtifactDir, revealLocalPath, type ArtifactDirEntry } from './lib/localPaths'
import styles from './employees.module.scss'

/** 分组抬头文案：与 TaskArtifactsPage 同口径。 */
function groupLabel(source: TaskArtifactsResultWire['groups'][number]['source']): string {
  if (source === 'team-history') return '群工作空间'
  if (source === 'employee-history') return '数字员工工作空间'
  if (source === 'session') return '群工作空间（任务会话）'
  return '群聊工作空间（回落）'
}

/** 筛选目标名（下拉当前值 → 标题用，目标被删则回落 id 片段）。 */
function targetLabel(value: string, teams: readonly TeamDetail[], employees: readonly EmployeeDetail[]): string {
  if (value.startsWith('team:')) {
    const id = value.slice(5)
    return teams.find((t) => t.id === id)?.name ?? id.slice(0, 8)
  }
  if (value.startsWith('emp:')) {
    const id = value.slice(4)
    return employees.find((e) => e.id === id)?.name ?? id.slice(0, 8)
  }
  return '全部群聊与员工'
}

/** 路径末段（工作空间根的可读短名）。 */
function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p
}

/**
 * 工作空间行的标题（2026-12-08 用户口径）。
 *
 * 员工工作空间的目录名是 `employee-<uuid>`，直接摆出来既不可读、也没法认人，
 * 所以这里换成**员工姓名**。查不到（员工已删/已归档且列表里没有）才回落到
 * 「已删除员工 + id 片段」，绝不把整串 uuid 再吐回去。
 * 员工列表还没回来时（null）保持原目录名，避免先闪一个「已删除」。
 */
function groupTitle(
  g: TaskArtifactsResultWire['groups'][number],
  employees: readonly EmployeeDetail[] | null,
): string {
  const label = groupLabel(g.source)
  const base = baseName(g.root)
  const empId = /^employee-(.+)$/.exec(base)?.[1]
  if (empId !== undefined && employees !== null) {
    const emp = employees.find((e) => e.id === empId)
    return `${label} · ${emp?.name ?? `已删除员工 ${empId.slice(0, 8)}`}`
  }
  return `${label} · ${base}`
}

/** 文件夹行的数量列：直接子文件 + 直接子文件夹；-1/未知不显示。 */
function childCountsLabel(entry: ArtifactDirEntry): string {
  const f = entry.childFileCount
  const d = entry.childDirCount
  if (f === undefined && d === undefined) return ''
  const parts: string[] = []
  if (typeof f === 'number' && f >= 0) parts.push(`${f} 个文件`)
  if (typeof d === 'number' && d >= 0) parts.push(`${d} 个文件夹`)
  return parts.join(' · ')
}

/** 工作空间根节点没走宿主列表前，用递归扫描结果聚合直接子项数量。 */
function rootCounts(items: readonly { path: string }[]): Pick<ArtifactDirEntry, 'childFileCount' | 'childDirCount'> {
  let files = 0
  const dirs = new Set<string>()
  for (const it of items) {
    const rel = it.path.replace(/\\/g, '/')
    const slash = rel.indexOf('/')
    if (slash === -1) files += 1
    else dirs.add(rel.slice(0, slash))
  }
  return { childFileCount: files, childDirCount: dirs.size }
}

/**
 * 树节点：文件夹就地展开/收起（懒加载下级）；文件点开右侧分屏预览。
 * 加载态一律行内——绝不复用全屏 `.loading` 遮罩（会把整个面板盖成「读取中…」）。
 */
function HistoryDirNode({
  entry,
  depth,
  activePath,
  note,
  onOpenFile,
  onReveal,
}: {
  entry: ArtifactDirEntry
  depth: number
  activePath: string | null
  /** 不可读工作空间根的说明；有值时数量列改显示它。 */
  note?: string | null
  onOpenFile: (path: string) => void
  onReveal: (path: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<ArtifactDirEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 节点会随父级收起 / 筛选切换而卸载：卸载后 RPC 回来不再 setState。
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const loadChildren = (): void => {
    setError(null)
    setLoading(true)
    void listArtifactDir(entry.path)
      .then((res) => {
        if (!aliveRef.current) return
        setLoading(false)
        if (!res.ok) {
          setError(res.error ?? '读取目录失败')
          return
        }
        setChildren(res.entries.filter((e) => !e.hidden))
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return
        setLoading(false)
        setError(err instanceof Error ? err.message : String(err))
      })
  }

  const toggle = (): void => {
    if (!entry.isDir) {
      onOpenFile(entry.path)
      return
    }
    if (expanded) {
      setExpanded(false)
      return
    }
    // 已缓存的子项就地复用；失败（children 仍为 null）允许下次点再试；加载中不重复发请求。
    if (children === null && !loading) loadChildren()
    setExpanded(true)
  }

  const handleKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      toggle()
    }
  }

  const reveal = (ev: ReactMouseEvent<HTMLButtonElement>): void => {
    ev.stopPropagation() // 别触发整行的展开/收起
    onReveal(entry.path)
  }

  const counts = note ?? childCountsLabel(entry)
  const rowClass = [
    styles.histTreeRow,
    depth === 0 ? styles.histTreeRoot : '',
    activePath === entry.path ? styles.histTreeRowActive : '',
  ].filter(Boolean).join(' ')

  return (
    <div className={styles.histTreeNode}>
      <div
        role="button"
        tabIndex={0}
        className={rowClass}
        style={{ paddingLeft: `${10 + depth * 16}px` }}
        title={entry.path}
        aria-label={entry.isDir ? `展开或收起目录 ${entry.name}` : `预览文件 ${entry.name}`}
        onClick={toggle}
        onKeyDown={handleKeyDown}
      >
        {entry.isDir ? (
          <span className={expanded ? `${styles.histCaret} ${styles.histCaretOpen}` : styles.histCaret}>
            {ICONS.down}
          </span>
        ) : (
          <span className={styles.histCaret} aria-hidden="true" />
        )}
        <span className={styles.histIcon}>{ICONS[entry.isDir ? 'folder' : 'filetext']}</span>
        <span className={styles.histTreeName}>{entry.name}</span>
        {entry.isDir && counts !== '' && <span className={styles.histTreeCount}>{counts}</span>}
        {entry.isDir && expanded && loading && (
          <span className={styles.histSpin} role="status" aria-label="读取中" title="读取中…" />
        )}
        {entry.isDir && (
          <button
            type="button"
            className={styles.histReveal}
            onClick={reveal}
            title="在文件夹中打开"
            aria-label={`在文件夹中打开 ${entry.name}`}
          >
            {ICONS.folder}
          </button>
        )}
      </div>
      {entry.isDir && expanded && (
        <div className={styles.histTreeChildren}>
          {error !== null && <div className={styles.histTreeHint}>读取子目录失败：{error}</div>}
          {error === null && !loading && children !== null && children.length === 0 && (
            <div className={styles.histTreeHint}>（空文件夹）</div>
          )}
          {children?.map((c) => (
            <HistoryDirNode
              key={c.path}
              entry={c}
              depth={depth + 1}
              activePath={activePath}
              onOpenFile={onOpenFile}
              onReveal={onReveal}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export default function HistoryArtifactsPage({ initialTarget, rpc, onBack }: {
  /** 进入页时的筛选目标（任务板下拉当前值）；页内可再切换。 */
  initialTarget: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  const [target, setTarget] = useState(initialTarget)
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [result, setResult] = useState<TaskArtifactsResultWire | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const split = useSplitWorkspace()
  const activePath = split.activeTarget?.kind === 'file' ? split.activeTarget.path : null

  // 下拉选项数据（一次拉回，失败不阻断页面：至少保留「全部」）
  useEffect(() => {
    let alive = true
    void Promise.all([
      rpc.teamList().catch(() => [] as TeamDetail[]),
      rpc.employeeList().catch(() => [] as EmployeeDetail[]),
    ]).then(([t, e]) => {
      if (!alive) return
      setTeams(t)
      setEmployees(e)
    })
    return () => { alive = false }
  }, [rpc])

  // 切换筛选目标 → 重新扫描对应工作空间（树会随 groups 一起重建，展开态自然清空）
  useEffect(() => {
    let alive = true
    setResult(null)
    setLoadError(null)
    setActionError(null)
    void rpc.workspaceArtifacts(target)
      .then((r) => { if (alive) setResult(r) })
      .catch((err: unknown) => { if (alive) setLoadError(err instanceof Error ? err.message : String(err)) })
    return () => { alive = false }
  }, [rpc, target])

  const groups = result?.groups ?? []
  const name = targetLabel(target, teams ?? [], employees ?? [])
  const headTitle = `历史产物 · ${name}`

  const handlePreview = useCallback((abs: string): void => {
    split.openTab({ kind: 'file', path: abs })
  }, [split])

  const handleReveal = useCallback((abs: string): void => {
    void revealLocalPath(abs).then((r) => {
      if (r === 'opened') {
        setActionError(null)
        return
      }
      setActionError(r === 'unavailable'
        ? '浏览器环境打不开本地文件管理器——请用桌面壳打开本页再试。'
        : '打开所在文件夹失败，该目录可能已被移动或删除。')
    })
  }, [])

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <SplitLayout workspace={split} scopeMain={false}>
        <div className={styles.chatHead}>
          <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
          <span className={styles.pubHeadTitle}>{headTitle}</span>
          <select
            className={styles.histTargetSelect}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            aria-label="按团队或数字员工查看历史产物"
            title="切换要查看的工作空间"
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
          {result !== null && <span className={styles.artCount}>{groups.length} 个工作空间</span>}
          <div className={styles.ssnWrap}>
            <button
              type="button"
              className={split.open ? `${styles.headGhost} ${splitCss.toggleOn}` : styles.headGhost}
              title={split.open ? '收起分屏' : '展开分屏（点文件名在右侧预览）'}
              aria-label={split.open ? '收起分屏' : '展开分屏'}
              aria-pressed={split.open}
              onClick={split.toggle}
            >
              <ChatPaneIconSplit />
            </button>
          </div>
        </div>

        <div className={styles.artScroll}>
          {loadError !== null && <div className={styles.chatError}>{loadError}</div>}
          {result === null && loadError === null && <div className={styles.chatHint}>扫描工作空间中…</div>}
          {result !== null && result.note !== null && <div className={styles.chatHint}>{result.note}</div>}
          {actionError !== null && <div className={styles.chatError}>{actionError}</div>}

          {result !== null && (
            <div className={styles.artGroup}>
              <div className={styles.artRoot}>
                {name}：共 {groups.length} 个工作空间，点标题或文件夹图标展开下一级文件与目录
              </div>
              {groups.length === 0 && <div className={styles.chatHint}>当前筛选目标下还没有工作空间。</div>}
              <div className={styles.artList}>
                {groups.map((g) => {
                  const entry: ArtifactDirEntry = {
                    name: groupTitle(g, employees),
                    path: g.root,
                    isDir: true,
                    hidden: false,
                    ...rootCounts(g.items),
                  }
                  return (
                    <HistoryDirNode
                      key={g.root}
                      entry={entry}
                      depth={0}
                      activePath={activePath}
                      note={g.note}
                      onOpenFile={handlePreview}
                      onReveal={handleReveal}
                    />
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </SplitLayout>
    </aside>
  )
}

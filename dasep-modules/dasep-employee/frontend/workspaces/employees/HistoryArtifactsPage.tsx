/**
 * 历史产物页 ——「目录浏览」版（2026-12-07 用户口径）。
 *
 * 与 `TaskArtifactsPage`（列表「产物」按钮 → 任务对应单聊/群工作空间）**完全分开**：
 * 那个页面一字不改，本页只服务任务板头部「历史产物」/ 群聊「…→历史产物」入口。
 *
 * ## 三条用户口径（对应三张截图）
 *  1. **显示工作空间当前目录的下一级「文件 + 目录」**，而不是把整个工作空间递归平铺成
 *     52 行深层文件（旧行为）。像资源管理器那样可点目录进入、可返回上级。
 *  2. 顶部那行显示**当前所在目录**（随下钻变化），点击在资源管理器中打开该目录。
 *  3. 页内带**团队/员工下拉**，切换即重新扫描对应工作空间（与任务板下拉同口径）。
 *
 * ## 数据来源（两条路，主 + 兜底）
 *  - 主：`dasep/fs/listLocalDir`（壳 host 已有能力，分屏「工作目录」视图在用）列**真实**
 *    直接子项，含**空目录**（`archive/` `inbox/` `work/` 这类递归扫文件永远拿不到）。
 *    零后端改动、不用重启 DSH。
 *  - 大小/修改时间：复用 `workspaceArtifacts` 返回的全量文件（含 size/mtime），按相对路径
 *    匹配当前目录下的条目；目录显示其下文件数与最新 mtime。
 *  - 兜底：host 方法不可用（浏览器预览 / 老壳）时，用全量文件在前端聚合出下一级
 *    目录树 —— 只是不含空目录，绝不白屏。
 *
 * 行内交互：点文件名 → 右侧分屏预览；点目录名 → 进入；点当前目录行 → 资源管理器打开。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChatPaneIconSplit, ICONS, SplitLayout, splitCss, useSplitWorkspace } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { TaskArtifactGroupWire, TaskArtifactItemWire, TaskArtifactsResultWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { joinArtifactPath, listArtifactDir, revealLocalPath, type ArtifactDirEntry } from './lib/localPaths'
import styles from './employees.module.scss'

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fmtDateTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 分组抬头文案：与 TaskArtifactsPage 同口径。 */
function groupLabel(source: TaskArtifactGroupWire['source']): string {
  if (source === 'team-history') return '群工作空间'
  if (source === 'employee-history') return '数字员工工作空间'
  if (source === 'session') return '群工作空间（任务会话）'
  return '群聊工作空间（回落）'
}

/** 一行目录条目（目录 + 文件统一形态）。size/mtime 为 null 表示拿不到（显示占位）。 */
interface DirRow {
  name: string
  isDir: boolean
  size: number | null
  mtime: number | null
  /** 目录下（递归）文件数；文件行为 null。用于「N 个文件」列。 */
  childCount: number | null
}

/** 从 `workspaceArtifacts` 全量递归文件里，按当前目录段切出「下一级」条目的 name/isDir。 */
function aggregateNames(items: readonly TaskArtifactItemWire[], segments: readonly string[]): Array<{ name: string; isDir: boolean }> {
  const prefix = segments.length === 0 ? '' : `${segments.join('/')}/`
  const dirs = new Set<string>()
  const files = new Set<string>()
  for (const it of items) {
    if (!it.path.startsWith(prefix)) continue
    const rest = it.path.slice(prefix.length)
    if (rest === '') continue
    const slash = rest.indexOf('/')
    if (slash === -1) files.add(rest)
    else dirs.add(rest.slice(0, slash))
  }
  const out: Array<{ name: string; isDir: boolean }> = []
  for (const name of [...dirs].sort((a, b) => a.localeCompare(b))) out.push({ name, isDir: true })
  for (const name of [...files].sort((a, b) => a.localeCompare(b))) out.push({ name, isDir: false })
  return out
}

/**
 * 给「下一级」条目补元数据：文件查精确相对路径；目录统计其下文件数与最新 mtime。
 * 排序：目录在前（名称序）、文件在后（mtime 倒序，沿用旧页「按修改时间倒序」口径）。
 */
function mergeRows(
  names: ReadonlyArray<{ name: string; isDir: boolean }>,
  items: readonly TaskArtifactItemWire[],
  segments: readonly string[],
): DirRow[] {
  const prefix = segments.length === 0 ? '' : `${segments.join('/')}/`
  const byPath = new Map<string, TaskArtifactItemWire>()
  for (const it of items) byPath.set(it.path, it)

  const dirRows: DirRow[] = []
  const fileRows: DirRow[] = []
  for (const n of names) {
    const rel = `${prefix}${n.name}`
    if (n.isDir) {
      const dirPrefix = `${rel}/`
      let count = 0
      let latest = 0
      for (const it of items) {
        if (!it.path.startsWith(dirPrefix)) continue
        count += 1
        if (it.mtime > latest) latest = it.mtime
      }
      dirRows.push({ name: n.name, isDir: true, size: null, mtime: latest > 0 ? latest : null, childCount: count })
    } else {
      const hit = byPath.get(rel)
      fileRows.push({ name: n.name, isDir: false, size: hit?.size ?? null, mtime: hit?.mtime ?? null, childCount: null })
    }
  }
  dirRows.sort((a, b) => a.name.localeCompare(b.name))
  fileRows.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || a.name.localeCompare(b.name))
  return [...dirRows, ...fileRows]
}

/** host 列目录结果 → 统一的 name/isDir（过滤隐藏项，与资源管理器默认视图一致）。 */
function namesFromHost(entries: readonly ArtifactDirEntry[]): Array<{ name: string; isDir: boolean }> {
  return entries
    .filter((e) => !e.hidden)
    .map((e) => ({ name: e.name, isDir: e.isDir }))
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

export default function HistoryArtifactsPage({ initialTarget, rpc, onBack }: {
  /** 进入页时的筛选目标（任务板下拉当前值）；页内可再切换。 */
  initialTarget: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  // ── 页内筛选下拉（诉求 3：与团队/员工联动）──
  const [target, setTarget] = useState(initialTarget)
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)

  // ── 工作空间扫描结果（每个 group = 一个工作空间根）──
  const [result, setResult] = useState<TaskArtifactsResultWire | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  /**
   * 目录导航：activeRoot=null 表示「工作空间列表」层（多工作空间时先选一个）；
   * 非 null 时 segments 是相对 root 的下钻段（空 = 工作空间根）。
   * cwd 由二者派生，避免自己拼 Windows/POSIX 分隔符出错。
   */
  const [activeRoot, setActiveRoot] = useState<string | null>(null)
  const [segments, setSegments] = useState<string[]>([])
  const [hostEntries, setHostEntries] = useState<ArtifactDirEntry[] | null>(null)
  const [dirLoading, setDirLoading] = useState(false)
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

  // 切换筛选目标 → 重新扫描对应工作空间，并把目录导航退回顶层
  useEffect(() => {
    let alive = true
    setResult(null)
    setLoadError(null)
    setActiveRoot(null)
    setSegments([])
    setHostEntries(null)
    setActionError(null)
    void rpc.workspaceArtifacts(target)
      .then((r) => { if (alive) setResult(r) })
      .catch((err: unknown) => { if (alive) setLoadError(err instanceof Error ? err.message : String(err)) })
    return () => { alive = false }
  }, [rpc, target])

  const groups = result?.groups ?? []
  /**
   * 单工作空间时**自动进入**其根目录：对齐图2 的资源管理器首屏，不必先点一次「工作空间」。
   * 纯派生、零 effect：切换 target 后 result 一回来即生效，无 setState 竞态。
   * 多工作空间时 activeRoot=null 仍是「工作空间列表」层，由用户点选后再下钻。
   */
  const effectiveRoot = activeRoot ?? (groups.length === 1 ? groups[0]?.root ?? null : null)
  /** 当前工作空间对应的 group（拿它的全量 items 补 size/mtime）。 */
  const activeGroup = useMemo(
    () => groups.find((g) => g.root === effectiveRoot) ?? null,
    [groups, effectiveRoot],
  )
  const allItems = useMemo(() => activeGroup?.items ?? [], [activeGroup])

  /** 当前目录绝对路径（effectiveRoot + segments）；多工作空间列表层为 null。 */
  const cwd = effectiveRoot === null
    ? null
    : segments.length === 0 ? effectiveRoot : joinArtifactPath(effectiveRoot, segments.join('/'))

  // 进入某个目录时列真实子项（含空目录）。失败 → hostEntries=null，走前端聚合兜底。
  useEffect(() => {
    if (cwd === null) {
      setHostEntries(null)
      setDirLoading(false)
      return
    }
    let alive = true
    setDirLoading(true)
    setHostEntries(null)
    void listArtifactDir(cwd)
      .then((res) => { if (alive) setHostEntries(res.ok ? res.entries : null) })
      .catch(() => { if (alive) setHostEntries(null) })
      .finally(() => { if (alive) setDirLoading(false) })
    return () => { alive = false }
  }, [cwd])

  /** 当前层要渲染的条目。 */
  const rows = useMemo<DirRow[]>(() => {
    if (cwd === null) return []
    const names = hostEntries !== null ? namesFromHost(hostEntries) : aggregateNames(allItems, segments)
    return mergeRows(names, allItems, segments)
  }, [cwd, hostEntries, allItems, segments])

  const handlePreview = useCallback((abs: string): void => {
    split.openTab({ kind: 'file', path: abs })
  }, [split])

  const enterDir = (name: string): void => {
    setSegments((prev) => [...prev, name])
    setActionError(null)
  }

  /** 返回上级：已在根 → 回「工作空间列表」层（多工作空间）或留在根（单工作空间）。 */
  const goUp = (): void => {
    if (segments.length > 0) {
      setSegments((prev) => prev.slice(0, -1))
    } else if (groups.length > 1) {
      setActiveRoot(null)
    }
    setActionError(null)
  }

  /** 面包屑：点第 i 段回到那一级。i=-1 = 回到工作空间根。 */
  const crumbTo = (i: number): void => {
    setSegments((prev) => prev.slice(0, i + 1))
    setActionError(null)
  }

  /** 诉求 2：点击当前目录行 → 在资源管理器中打开该目录。 */
  const revealCwd = (): void => {
    if (cwd === null) return
    void revealLocalPath(cwd).then((r) => {
      if (r === 'opened') {
        setActionError(null)
        return
      }
      setActionError(r === 'unavailable'
        ? '浏览器环境打不开本地文件管理器——请用桌面壳打开本页再试。'
        : '打开所在文件夹失败，该目录可能已被移动或删除。')
    })
  }

  const name = targetLabel(target, teams ?? [], employees ?? [])
  const headTitle = `历史产物 · ${name}`
  /** 顶层「工作空间列表」条目数；进入目录后显示当前层条目数。 */
  const count = cwd === null ? groups.length : rows.length
  const countUnit = cwd === null ? '个工作空间' : '项'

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
          {result !== null && <span className={styles.artCount}>{count} {countUnit}</span>}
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

          {/* ── 顶层：多工作空间时先选一个 ── */}
          {result !== null && cwd === null && (
            <div className={styles.artGroup}>
              <div className={styles.artRoot}>{name}：共 {groups.length} 个工作空间，点一个进入查看下一级文件与目录</div>
              {groups.length === 0 && <div className={styles.chatHint}>当前筛选目标下还没有工作空间。</div>}
              <div className={styles.artList}>
                {groups.map((g) => (
                  <div key={g.root} className={styles.artRow} title={g.root}>
                    <button
                      type="button"
                      className={styles.artName}
                      title={`进入 ${g.root}`}
                      onClick={() => { setActiveRoot(g.root); setSegments([]); setActionError(null) }}
                    >
                      <span className={styles.histIcon}>{ICONS['folder']}</span>{groupLabel(g.source)} · {g.root.split(/[\\/]/).pop() || g.root}
                    </button>
                    <span className={styles.artPath}>{g.root}</span>
                    <span className={styles.artMeta}>{g.note !== null ? '不可读' : `${g.items.length} 个文件`}</span>
                    <span className={styles.artMeta} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── 目录浏览层 ── */}
          {result !== null && cwd !== null && (
            <div className={styles.artGroup}>
              {/* 面包屑 + 返回上级 */}
              <div className={styles.histNav}>
                <button
                  type="button"
                  className={styles.histUpBtn}
                  onClick={goUp}
                  disabled={segments.length === 0 && groups.length <= 1}
                  title="返回上级"
                >
                  ← 上级
                </button>
                <div className={styles.histCrumbs}>
                  {groups.length > 1 && (
                    <button type="button" className={styles.histCrumb} onClick={() => { setActiveRoot(null); setSegments([]) }}>
                      工作空间
                    </button>
                  )}
                  <button type="button" className={styles.histCrumb} onClick={() => crumbTo(-1)} title={effectiveRoot ?? ''}>
                    {effectiveRoot?.split(/[\\/]/).pop() || '根'}
                  </button>
                  {segments.map((seg, i) => (
                    <span key={`${seg}-${i}`} className={styles.histCrumbWrap}>
                      <span className={styles.histCrumbSep}>›</span>
                      <button type="button" className={styles.histCrumb} onClick={() => crumbTo(i)}>{seg}</button>
                    </span>
                  ))}
                </div>
              </div>

              {/* 诉求 2：当前目录行，点击在资源管理器打开 */}
              <button
                type="button"
                className={styles.histCwd}
                onClick={revealCwd}
                title="在资源管理器中打开当前目录"
              >
                <span className={styles.histIcon}>{ICONS['folder']}</span>
                <span className={styles.histCwdPath}>{cwd}</span>
                <span className={styles.histCwdHint}>在文件夹中打开 ↗</span>
              </button>

              {activeGroup?.note !== null && activeGroup?.note !== undefined && (
                <div className={styles.chatHint}>{activeGroup.note}</div>
              )}
              {dirLoading && <div className={styles.chatHint}>读取目录中…</div>}
              {!dirLoading && rows.length === 0 && (
                <div className={styles.chatHint}>这个目录是空的（或当前环境无法读取，且没有历史文件记录）。</div>
              )}
              {!dirLoading && rows.length > 0 && (
                <div className={styles.artList}>
                  {rows.map((r) => {
                    const abs = joinArtifactPath(cwd, r.name)
                    const isActive = activePath === abs
                    return (
                      <div key={r.name} className={isActive ? `${styles.artRow} ${styles.artRowActive}` : styles.artRow} title={abs}>
                        {r.isDir ? (
                          <button
                            type="button"
                            className={styles.artName}
                            title={`进入 ${r.name}`}
                            aria-label={`进入目录 ${r.name}`}
                            onClick={() => enterDir(r.name)}
                          >
                            <span className={styles.histIcon}>{ICONS['folder']}</span>{r.name}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={styles.artName}
                            title={`在右侧分屏预览 ${r.name}`}
                            aria-label={`在右侧分屏预览 ${r.name}`}
                            onClick={() => handlePreview(abs)}
                          >
                            <span className={styles.histIcon}>{ICONS['filetext']}</span>{r.name}
                          </button>
                        )}
                        <span className={styles.artPath}>
                          {r.isDir ? `文件夹${r.childCount !== null && r.childCount > 0 ? ` · ${r.childCount} 个文件` : ''}` : ''}
                        </span>
                        <span className={styles.artMeta}>{r.size === null ? '—' : fmtSize(r.size)}</span>
                        <span className={styles.artMeta}>{r.mtime === null ? '—' : fmtDateTime(r.mtime)}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </SplitLayout>
    </aside>
  )
}

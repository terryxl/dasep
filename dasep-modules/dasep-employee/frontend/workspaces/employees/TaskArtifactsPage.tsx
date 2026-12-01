/**
 * 产物页 —— 列表「产物」按钮 / 群聊「…→历史产物」跳进来的独立页。
 *
 * 两种模式共用同一套列表 + 右侧分屏预览（2026-11-30 群历史产物并入）：
 *   ① taskId 模式（任务板「产物」）：后端 `employee/taskArtifacts` 分组返回——
 *      `session` = 该任务会话工作目录、`team-fallback` = 老会话 cwd 未落库的回落，
 *      都按任务开工时间过滤 mtime（只看该任务新写出的文件）。
 *   ② historyTarget 模式（任务板「历史产物」）：后端 `employee/workspaceArtifacts` 按筛选目标
 *      （`team:<id>` / `emp:<id>` / 空=全部）返回对应工作空间**全量**文件（`team-history` /
 *      `employee-history` 组，mtime 倒序）—— 任务删库后故意留下的 .md 产物也能翻出来。
 *
 * 行内交互：**点文件名** → 右侧分屏预览（md/代码/图片应用内渲染）。
 * 分屏默认收起，点标题时由 `openTab()` 自动展开；标题栏开关可随时展开/收起。
 */
import { useEffect, useState } from 'react'
import {
  ChatPaneIconSplit,
  SplitLayout,
  splitCss,
  useSplitWorkspace,
} from '@dasep-ai/component'
import type { TaskArtifactsResultWire, TaskArtifactGroupWire, TaskArtifactItemWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { joinArtifactPath } from './lib/localPaths'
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

/** 分组抬头文案：历史产物是「全量、不按任务过滤」，不能复用任务的「只列开工之后」。 */
function groupLabel(source: TaskArtifactGroupWire['source']): string {
  if (source === 'team-history') return '群工作空间（全部历史产物）'
  if (source === 'employee-history') return '数字员工工作空间（全部历史产物）'
  if (source === 'session') return '群工作空间（任务会话）'
  return '群聊工作空间（回落）'
}

/** 单个扫描根的列表（组内按修改时间倒序；后端已排好，这里保序渲染）。 */
function ArtifactGroupBlock({ group, onPreview, activePath }: {
  group: TaskArtifactGroupWire
  /** 在右侧分屏预览（与聊天页同一套 SplitWorkspace）。 */
  onPreview: (abs: string) => void
  /** 当前分屏正在预览的文件绝对路径，用于行高亮。 */
  activePath: string | null
}) {
  const fileName = (p: string): string => {
    const i = p.lastIndexOf('/')
    return i === -1 ? p : p.slice(i + 1)
  }
  const history = group.source === 'team-history' || group.source === 'employee-history'
  return (
    <div className={styles.artGroup}>
      <div className={styles.artRoot} title={group.root}>
        {groupLabel(group.source)}：{group.root}
        {history ? '（全部历史文件，按修改时间倒序）' : '（只列任务开工之后新写出的文件）'}
      </div>
      {group.note !== null && <div className={styles.chatHint}>{group.note}</div>}
      {group.note === null && group.items.length === 0 && (
        <div className={styles.chatHint}>
          {history
            ? '这个群工作空间里还没有文件——员工写出的 .md 会落在这里，历史产物会一直保留。'
            : '任务开工后这个群工作空间里还没有新写出的文件——员工执行中会陆续落盘，稍后回来刷新查看。'}
        </div>
      )}
      {group.items.length > 0 && (
        <div className={styles.artList}>
          {group.items.map((it: TaskArtifactItemWire) => {
            const abs = joinArtifactPath(group.root, it.path)
            const name = fileName(it.path)
            return (
              <div key={it.path} className={activePath === abs ? `${styles.artRow} ${styles.artRowActive}` : styles.artRow} title={abs}>
                <button
                  type="button"
                  className={styles.artName}
                  title={`在右侧分屏预览 ${name}`}
                  aria-label={`在右侧分屏预览 ${name}`}
                  onClick={() => onPreview(abs)}
                >
                  {name}
                </button>
                <span className={styles.artPath}>{it.path}</span>
                <span className={styles.artMeta}>{fmtSize(it.size)}</span>
                <span className={styles.artMeta}>{fmtDateTime(it.mtime)}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * taskId / historyTarget 二选一：传 historyTarget（可为 '' = 全部）= 历史产物（全量），
 * 否则按 taskId 走任务产物。调用方用 historyTarget !== undefined 判定，空串也是合法的「全部」。
 */
export default function TaskArtifactsPage({ taskId, taskTitle, historyTarget, historyName, rpc, onBack }: {
  taskId?: string
  /** 头部展示用（任务产物模式带任务名）。 */
  taskTitle?: string
  /** 历史产物模式：'team:<id>' / 'emp:<id>' / ''（全部）；传了就走历史产物。 */
  historyTarget?: string
  /** 历史产物模式：头部展示的筛选对象名（群名 / 员工名 / 全部）。 */
  historyName?: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  const [result, setResult] = useState<TaskArtifactsResultWire | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 右侧分屏：与聊天页同一份公共实现（横条 / 正文 / 拖拽 / 全屏全在里面）。
  // 默认不展开（useSplitWorkspace 初始 open=false），点文件名时 openTab 顺带展开。
  const split = useSplitWorkspace()

  useEffect(() => {
    let alive = true
    const load = historyTarget !== undefined
      ? rpc.workspaceArtifacts(historyTarget)
      : rpc.taskArtifacts(taskId ?? '')
    load
      .then((r) => {
        if (alive) setResult(r)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [rpc, taskId, historyTarget])

  /** 在右侧分屏预览产物文件（md / 代码 / 图片直接渲染；其它类型给出「用默认应用打开」）。 */
  const handlePreview = (abs: string): void => {
    split.openTab({ kind: 'file', path: abs })
  }

  const isHistory = historyTarget !== undefined
  const activePath = split.activeTarget?.kind === 'file' ? split.activeTarget.path : null
  const total = result?.groups.reduce((n, g) => n + g.items.length, 0) ?? 0
  const headTitle = isHistory
    ? `历史产物${historyName !== undefined && historyName !== '' ? ` · ${historyName}` : ''}`
    : `任务产物${taskTitle !== undefined && taskTitle !== '' ? ` · ${taskTitle}` : ''}`

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      {/* 与聊天页同款右侧分屏：左列 = 产物列表，右列 = 横条 + 文件正文。
          scopeMain=false：本页不走「消息区链接自动接管」，文件由列表显式 openTab 打开。 */}
      <SplitLayout workspace={split} scopeMain={false}>
        <div className={styles.chatHead}>
          <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
          <span className={styles.pubHeadTitle}>{headTitle}</span>
          {result !== null && result.groups.length > 0 && (
            <span className={styles.artCount}>{total} 个文件</span>
          )}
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
          {error !== null && <div className={styles.chatError}>{error}</div>}
          {result === null && error === null && <div className={styles.chatHint}>扫描工作空间中…</div>}
          {result !== null && result.note !== null && <div className={styles.chatHint}>{result.note}</div>}
          {result !== null && result.groups.map((g) => (
            <ArtifactGroupBlock
              key={g.root}
              group={g}
              onPreview={handlePreview}
              activePath={activePath}
            />
          ))}
        </div>
      </SplitLayout>
    </aside>
  )
}

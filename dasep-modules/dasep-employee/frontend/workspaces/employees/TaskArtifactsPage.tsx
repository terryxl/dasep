/**
 * 任务产物页（2026-10-30 二次改版）—— 列表「产物」按钮跳转进来的独立页。
 *
 * 数据：后端 `employee/taskArtifacts` 分组返回——
 *   ① `session` 组：该任务会话自己的工作目录（每任务一个子目录，**整目录即产物**，无 mtime 过滤）；
 *   ② `team-fallback` 组：老会话 cwd 未落库 → 团队工作空间 + 「开工后新写出」过滤。
 *
 * 每行两个操作（桌面壳桥，浏览器里置灰）：
 *   - 「打开」：系统默认程序打开文件（`open_path`，双击语义）；
 *   - 「所在目录」：资源管理器中定位该文件（`reveal_path`，文件被选中 + 窗口提前台）。
 */
import { useEffect, useState } from 'react'
import type { TaskArtifactsResultWire, TaskArtifactGroupWire, TaskArtifactItemWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import { hasLocalPathBridge, joinArtifactPath, openLocalPath, revealLocalPath } from './lib/localPaths'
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

/** 单个扫描根的列表（组内按修改时间倒序；后端已排好，这里保序渲染）。 */
function ArtifactGroupBlock({ group, canOpen, onOpen, onReveal }: {
  group: TaskArtifactGroupWire
  canOpen: boolean
  onOpen: (abs: string, name: string) => void
  onReveal: (abs: string, name: string) => void
}) {
  const fileName = (p: string): string => {
    const i = p.lastIndexOf('/')
    return i === -1 ? p : p.slice(i + 1)
  }
  return (
    <div className={styles.artGroup}>
      <div className={styles.artRoot} title={group.root}>
        {group.source === 'session' ? '任务工作目录' : '团队工作空间（回落）'}：{group.root}
        {group.source === 'team-fallback' ? '（只列任务开工之后新写出的文件）' : ''}
      </div>
      {group.note !== null && <div className={styles.chatHint}>{group.note}</div>}
      {group.note === null && group.items.length === 0 && (
        <div className={styles.chatHint}>
          {group.source === 'session'
            ? '该目录还是空的——员工执行中会陆续写出文件，稍后回来刷新查看。'
            : '任务开工后还没有写出新文件。'}
        </div>
      )}
      {group.items.length > 0 && (
        <div className={styles.artList}>
          {group.items.map((it: TaskArtifactItemWire) => {
            const abs = joinArtifactPath(group.root, it.path)
            const name = fileName(it.path)
            return (
              <div key={it.path} className={styles.artRow} title={abs}>
                <span className={styles.artName}>{name}</span>
                <span className={styles.artPath}>{it.path}</span>
                <span className={styles.artMeta}>{fmtSize(it.size)}</span>
                <span className={styles.artMeta}>{fmtDateTime(it.mtime)}</span>
                <span className={styles.artOps}>
                  <button
                    type="button"
                    className={styles.chatSend}
                    disabled={!canOpen}
                    title={canOpen ? `用系统默认程序打开 ${name}` : '浏览器环境不支持打开本地文件（用桌面壳打开本页可用）'}
                    onClick={() => onOpen(abs, name)}
                  >
                    打开
                  </button>
                  <button
                    type="button"
                    className={styles.chatSend}
                    disabled={!canOpen}
                    title={canOpen ? `在资源管理器中定位 ${name}` : '浏览器环境不支持（用桌面壳打开本页可用）'}
                    onClick={() => onReveal(abs, name)}
                  >
                    所在目录
                  </button>
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function TaskArtifactsPage({ taskId, taskTitle, rpc, onBack }: {
  taskId: string
  /** 头部展示用（列表点进来时带上任务名）。 */
  taskTitle: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  const [result, setResult] = useState<TaskArtifactsResultWire | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 操作回执（失败必须可见，绝不静默）：短提示条。 */
  const [notice, setNotice] = useState<string | null>(null)
  const canOpen = hasLocalPathBridge()

  useEffect(() => {
    let alive = true
    rpc.taskArtifacts(taskId)
      .then((r) => {
        if (alive) setResult(r)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [rpc, taskId])

  const handleOpen = (abs: string, name: string): void => {
    void openLocalPath(abs).then((r) => {
      setNotice(r === 'opened' ? null : r === 'unavailable' ? '浏览器环境打不开本地文件——用桌面壳打开本页再试。' : `打开失败：${name}（可能没有关联的打开程序）`)
    })
  }

  const handleReveal = (abs: string, name: string): void => {
    void revealLocalPath(abs).then((r) => {
      setNotice(r === 'opened' ? null : r === 'unavailable' ? '浏览器环境打不开资源管理器——用桌面壳打开本页再试。' : `定位失败：${name}（文件可能已被移动或删除）`)
    })
  }

  const total = result?.groups.reduce((n, g) => n + g.items.length, 0) ?? 0

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
        <span className={styles.pubHeadTitle}>任务产物{taskTitle !== '' ? ` · ${taskTitle}` : ''}</span>
        {result !== null && result.groups.length > 0 && (
          <span className={styles.artCount}>{total} 个文件{canOpen ? '' : '（浏览器预览，打开/定位需桌面壳）'}</span>
        )}
      </div>
      <div className={styles.artScroll}>
        {error !== null && <div className={styles.chatError}>{error}</div>}
        {notice !== null && <div className={styles.chatHint}>{notice}</div>}
        {result === null && error === null && <div className={styles.chatHint}>扫描工作空间中…</div>}
        {result !== null && result.note !== null && <div className={styles.chatHint}>{result.note}</div>}
        {result !== null && result.groups.map((g) => (
          <ArtifactGroupBlock key={g.root} group={g} canOpen={canOpen} onOpen={handleOpen} onReveal={handleReveal} />
        ))}
      </div>
    </aside>
  )
}

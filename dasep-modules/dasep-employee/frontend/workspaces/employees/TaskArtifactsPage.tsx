/**
 * 任务产物页（2026-10-30 改版）—— 列表「产物」按钮跳转进来的独立页。
 *
 * 展示团队工作空间里该任务开工（claimedAt，缺省 createdAt）之后新写出的文件
 * （后端 employee/taskArtifacts 扫描，按修改时间倒序）。团队未配置工作空间时给引导提示。
 */
import { useEffect, useState } from 'react'
import type { TaskArtifactsResultWire, TaskArtifactItemWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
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

export default function TaskArtifactsPage({ taskId, taskTitle, rpc, onBack }: {
  taskId: string
  /** 头部展示用（列表点进来时带上任务名）。 */
  taskTitle: string
  rpc: EmployeeRpc
  onBack: () => void
}) {
  const [result, setResult] = useState<TaskArtifactsResultWire | null>(null)
  const [error, setError] = useState<string | null>(null)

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

  const fileName = (p: string): string => {
    const i = p.lastIndexOf('/')
    return i === -1 ? p : p.slice(i + 1)
  }

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
        <span className={styles.pubHeadTitle}>任务产物{taskTitle !== '' ? ` · ${taskTitle}` : ''}</span>
      </div>
      <div className={styles.artScroll}>
        {error !== null && <div className={styles.chatError}>{error}</div>}
        {result === null && error === null && <div className={styles.chatHint}>扫描工作空间中…</div>}
        {result !== null && result.note !== null && <div className={styles.chatHint}>{result.note}</div>}
        {result !== null && result.note === null && (
          <>
            <div className={styles.artRoot} title={result.root ?? ''}>
              工作空间：{result.root}（只列任务开工之后新写出的文件）
            </div>
            {result.items.length === 0 && (
              <div className={styles.chatHint}>任务开工后还没有写出新文件——员工执行中会陆续产出，稍后回来刷新查看。</div>
            )}
            {result.items.length > 0 && (
              <div className={styles.artList}>
                {result.items.map((it: TaskArtifactItemWire) => (
                  <div key={it.path} className={styles.artRow} title={it.path}>
                    <span className={styles.artName}>{fileName(it.path)}</span>
                    <span className={styles.artPath}>{it.path}</span>
                    <span className={styles.artMeta}>{fmtSize(it.size)}</span>
                    <span className={styles.artMeta}>{fmtDateTime(it.mtime)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  )
}

/**
 * 聊天窗口右侧浮动「任务列表」竖条（2026-10-31）。
 *
 * 数据面：父级拉取；本组件分两组渲染 —— 「执行中」（非终态）与「历史任务」（已完成 /
 * 已叫停 / 已转死信）。行点击直达任务详情页（onOpenTask）；执行中行悬浮出「⋮」菜单：
 *   - 详细：面板内浮层看全字段（描述 / 检查点 / 最近失败 / 时间）；
 *   - 叫停：回调给父级（confirm + taskCancel，会真打断正在跑的轮次）；
 *   - 引用回复：回调给父级（把任务标题压成引用条挂到输入盒上沿）。
 * 执行耗时每 5s 本地重算（父级另有 10s 数据轮询；双保险，秒级观感不僵）。
 */
import { useEffect, useState } from 'react'
import type { TeamTaskWire } from './services/employee.rpc'
import styles from './employees.module.scss'
import { TASK_PHASE_LABEL, taskPhase, taskStatusTip } from './task-status'

/** 执行耗时文案：m:ss / h:mm:ss（执行中从 claimedAt 起算；排队中无）。 */
function elapsedText(fromMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - fromMs) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

function timeText(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function TaskListPanel({
  title,
  activeTasks,
  historyTasks,
  empNameOf,
  teamNameOf,
  stopBusyId,
  onClose,
  onStop,
  onQuote,
  onOpenTask,
}: {
  /** 面板抬头（「群聊任务」/「{员工名} 的任务」）。 */
  title: string
  /** 执行中（非终态）任务。 */
  activeTasks: readonly TeamTaskWire[]
  /** 历史任务（终态：已完成 / 已叫停 / 已转死信）。 */
  historyTasks: readonly TeamTaskWire[]
  /** 员工 id → 显示名（执行人列）。 */
  empNameOf: (id: string | null) => string
  /** 群聊 id → 显示名（单聊跨群聊时给每行标归属；群聊不传）。 */
  teamNameOf?: (id: string) => string
  /** 叫停请求进行中的任务 id（父级持有，按钮转圈禁点）。 */
  stopBusyId: string | null
  onClose: () => void
  onStop: (task: TeamTaskWire) => void
  onQuote: (task: TeamTaskWire) => void
  /** 行点击直达任务详情页；未注入 = 行不可点。 */
  onOpenTask?: (taskId: string, taskTitle: string) => void
}) {
  /** 打开了「⋮」菜单的行（单开；点别处行/再点收起）。 */
  const [menuFor, setMenuFor] = useState<string | null>(null)
  /** 「详细」浮层展示的任务。 */
  const [detail, setDetail] = useState<TeamTaskWire | null>(null)
  /** 协办子任务的原任务标题（原任务不在当前集时回落 null）。 */
  const parentTitleOf = (t: TeamTaskWire): string | null => {
    if (t.parentTaskId === null) return null
    return [...activeTasks, ...historyTasks].find((x) => x.id === t.parentTaskId)?.title ?? null
  }
  /** 秒表心跳：重算执行耗时（不拉数据）。 */
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((v) => v + 1), 5000)
    return () => { clearInterval(t) }
  }, [])

  const renderRow = (t: TeamTaskWire, canAct: boolean) => {
    // 与看板同一口径：待验收 / 返工中都不能算「执行中」（前者员工已交付在等人，后者是在返工）。
    const phase = taskPhase(t)
    const running = phase === 'in_progress' || phase === 'rework'
    const busy = stopBusyId === t.id
    return (
      <div
        key={t.id}
        className={styles.taskFloatRow}
        data-tip="查看任务详情"
        onClick={() => onOpenTask?.(t.id, t.title)}
      >
        <div className={styles.taskFloatRowMain}>
          <span className={styles.taskRowTitle} title={t.title}>{t.title}</span>
          <span className={running ? styles.taskPillRun : styles.taskPillWait} title={taskStatusTip(t)}>
            {TASK_PHASE_LABEL[phase]}
          </span>
        </div>
        <div className={styles.taskRowMeta}>
          <span className={styles.taskRowCell} title="执行耗时">
            {running && t.claimedAt !== null ? elapsedText(t.claimedAt, Date.now()) : '—'}
          </span>
          <span className={styles.taskRowCell} title="执行人">{empNameOf(t.ownerId)}</span>
          {teamNameOf !== undefined && (
            <span className={styles.taskRowCellTeam} title="所属群聊">{teamNameOf(t.teamId)}</span>
          )}
          {canAct && (
            <button
              type="button"
              className={styles.taskRowDots}
              aria-label="任务操作"
              onClick={(e) => { e.stopPropagation(); setMenuFor((v) => (v === t.id ? null : t.id)) }}
            >
              ⋮
            </button>
          )}
        </div>
        {menuFor === t.id && (
          <div className={styles.taskRowMenu}>
            <button type="button" className={styles.taskRowMenuItem} onClick={() => { setDetail(t); setMenuFor(null) }}>
              详细
            </button>
            <button
              type="button"
              className={styles.taskRowMenuItem}
              disabled={busy}
              title="叫停后任务终止，负责人正在跑的轮次会被立即打断"
              onClick={() => { setMenuFor(null); onStop(t) }}
            >
              {busy ? '叫停中…' : '叫停'}
            </button>
            <button type="button" className={styles.taskRowMenuItem} onClick={() => { setMenuFor(null); onQuote(t) }}>
              引用回复
            </button>
          </div>
        )}
      </div>
    )
  }

  const emptyAll = activeTasks.length === 0 && historyTasks.length === 0

  return (
    <div className={styles.taskFloat} role="dialog" aria-label={title}>
      <div className={styles.taskFloatHead}>
        <span className={styles.taskFloatTitle}>{title}</span>
        <span className={styles.taskFloatCount}>{activeTasks.length}</span>
        <button type="button" className={styles.taskFloatClose} aria-label="收起任务列表" onClick={onClose}>✕</button>
      </div>
      {emptyAll && (
        <div className={styles.taskFloatEmpty}>当前没有任务</div>
      )}
      <div className={styles.taskFloatBody}>
        {activeTasks.length > 0 && (
          <div className={styles.taskFloatSection}>
            执行中
            <span className={styles.taskFloatSectionCount}>{activeTasks.length}</span>
          </div>
        )}
        {activeTasks.map((t) => renderRow(t, true))}
        {historyTasks.length > 0 && (
          <div className={styles.taskFloatSection}>
            历史任务
            <span className={styles.taskFloatSectionCount}>{historyTasks.length}</span>
          </div>
        )}
        {historyTasks.map((t) => renderRow(t, false))}
      </div>
      {detail !== null && (
        <div className={styles.taskDetailMask} onClick={() => setDetail(null)}>
          <div className={styles.taskDetailCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.taskDetailHead}>
              <span className={styles.taskDetailTitle}>{detail.title}</span>
              <button type="button" className={styles.taskFloatClose} aria-label="关闭详情" onClick={() => setDetail(null)}>✕</button>
            </div>
            <div className={styles.taskDetailBody}>
              <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>状态</span><span title={taskStatusTip(detail)}>{TASK_PHASE_LABEL[taskPhase(detail)]}</span></div>
              <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>执行人</span><span>{empNameOf(detail.ownerId)}</span></div>
              {detail.delegateKind === 'assist' && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>协办自</span><span>{parentTitleOf(detail) ?? '原任务'}</span></div>
              )}
              {detail.delegateKind === 'forward' && detail.delegatedFromOwnerId !== null && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>转派</span><span>由 {empNameOf(detail.delegatedFromOwnerId)} 转交</span></div>
              )}
              {teamNameOf !== undefined && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>群聊</span><span>{teamNameOf(detail.teamId)}</span></div>
              )}
              <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>创建</span><span>{timeText(detail.createdAt)}</span></div>
              <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>开工</span><span>{detail.claimedAt !== null ? timeText(detail.claimedAt) : '—'}</span></div>
              {detail.description !== null && detail.description !== '' && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>描述</span><span className={styles.taskDetailDesc}>{detail.description}</span></div>
              )}
              {detail.checkpoint !== null && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>检查点</span><span>{detail.checkpoint.note}{detail.checkpoint.stage !== undefined ? `（${detail.checkpoint.stage}）` : ''}</span></div>
              )}
              {detail.lastError !== null && (
                <div className={styles.taskDetailLine}><span className={styles.taskDetailKey}>最近失败</span><span className={styles.taskDetailErr}>{detail.lastError}</span></div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

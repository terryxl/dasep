/**
 * 任务列表面板（2026-12-05 改版：从「聊天窗浮动竖条」升级为**右侧分屏自定义视图**）。
 *
 * 数据面：父级拉取并分好「执行中 / 历史任务」两组；本组件按**主子表**渲染 —— 与任务板
 * 同一口径复用 `groupTasks`（parentTaskId 优先、blockedBy 链兜底），主任务带展开箭头，
 * 子任务缩进挂在其下（默认折叠，点 ▸ 展开）。这样聊天侧「任务列表」与任务板看到的是
 * 同一棵主子树，不再把汇总容器的子任务摊成一条条平级行。
 *
 * 交互：行点击直达任务详情页（onOpenTask）；执行中行悬浮出「⋮」菜单：
 *   - 详细：面板内浮层看全字段（描述 / 检查点 / 最近失败 / 时间）；
 *   - 叫停：回调给父级（confirm + taskCancel，会真打断正在跑的轮次）；
 *   - 引用回复：回调给父级（把任务标题压成引用条挂到输入盒上沿）。
 * 执行耗时每 5s 本地重算（父级另有 10s 数据轮询；双保险，秒级观感不僵）。
 *
 * 容器：`embedded=true`（分屏）时铺满可用宽高、无浮层阴影；false = 聊天窗浮动竖条（兼容旧调用）。
 */
import { useEffect, useMemo, useState } from 'react'
import type { TeamTaskWire } from './services/employee.rpc'
import { groupTasks } from './TaskBoard'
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
  embedded = false,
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
  /** 分屏嵌入模式：铺满宽高、去掉浮层阴影 / 关闭按钮（分屏 tab 自带 ✕）。 */
  embedded?: boolean
}) {
  /** 打开了「⋮」菜单的行（单开；点别处行/再点收起）。 */
  const [menuFor, setMenuFor] = useState<string | null>(null)
  /** 「详细」浮层展示的任务。 */
  const [detail, setDetail] = useState<TeamTaskWire | null>(null)
  /** 展开的子任务组 id（默认全部折叠；与任务板一致，点 ▸ 展开 / ▾ 收起）。 */
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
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

  /** 两组各自做主子分组（与任务板 groupTasks 同口径）。 */
  const activeGroups = useMemo(() => groupTasks(activeTasks), [activeTasks])
  const historyGroups = useMemo(() => groupTasks(historyTasks), [historyTasks])

  const renderRow = (t: TeamTaskWire, canAct: boolean, isMain: boolean, childCount: number, isOpen: boolean) => {
    // 与看板同一口径：待验收 / 返工中都不能算「执行中」（前者员工已交付在等人，后者是在返工）。
    const phase = taskPhase(t)
    const running = phase === 'in_progress' || phase === 'rework'
    const busy = stopBusyId === t.id
    return (
      <div
        key={t.id}
        className={`${styles.taskFloatRow} ${isMain ? '' : styles.taskFloatSub}`}
        data-tip="查看任务详情"
        onClick={() => onOpenTask?.(t.id, t.title)}
      >
        <div className={styles.taskFloatRowMain}>
          {isMain ? (
            childCount > 0 ? (
              <button
                type="button"
                className={isOpen ? `${styles.taskChevron} ${styles.taskChevronOpen}` : styles.taskChevron}
                title={isOpen ? '收起子任务' : `展开 ${childCount} 个子任务`}
                onClick={(e) => { e.stopPropagation(); toggleExpand(t.id) }}
              >
                ›
              </button>
            ) : (
              /* 无子任务：不渲染可点箭头，只留等宽隐形占位，标题与有子任务的行对齐（2026-12-07）。 */
              <span className={`${styles.taskChevron} ${styles.taskChevronGhost}`} aria-hidden="true">›</span>
            )
          ) : (
            <span className={styles.taskSubIndent} aria-hidden="true" />
          )}
          <span className={styles.taskRowTitle} title={t.title}>{t.title}</span>
          {isMain && !isOpen && childCount > 0 && (
            <span className={styles.taskSubCount} title={`${childCount} 个子任务`}>{childCount}子</span>
          )}
          {/* 负责人（2026-12-05）：与标题同一行、紧挨状态徽章左侧。字体沿用原来的淡色小字
              （.taskRowOwner 与旧 .taskRowMeta 里的执行人同字号同色），不放大、不做彩色 pill。
              ownerId 为空时留空，不回落显示「管家 / 未分配」。 */}
          {t.ownerId !== null && (
            <span className={styles.taskRowOwner} title="负责人">{empNameOf(t.ownerId)}</span>
          )}
          <span className={running ? styles.taskPillRun : styles.taskPillWait} title={taskStatusTip(t)}>
            {TASK_PHASE_LABEL[phase]}
          </span>
        </div>
        {/* 第二行只放辅助信息（执行耗时 / 所属群聊 / 操作菜单）。负责人已挪到主行，
            无内容时整行不渲染 —— 否则历史任务会留下一条只有「—」的空行。 */}
        {(running && t.claimedAt !== null) || teamNameOf !== undefined || canAct ? (
          <div className={styles.taskRowMeta}>
            {running && t.claimedAt !== null && (
              <span className={styles.taskRowCell} title="执行耗时">{elapsedText(t.claimedAt, Date.now())}</span>
            )}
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
        ) : null}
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

  /** 一组任务（执行中 / 历史）：主子表渲染，主行带折叠箭头、子行缩进跟随。 */
  const renderGroup = (groups: ReturnType<typeof groupTasks>, canAct: boolean) =>
    groups.map((g) => {
      const isOpen = expanded.has(g.task.id)
      return (
        <div key={g.task.id} className={styles.taskFloatGroup}>
          {renderRow(g.task, canAct, true, g.children.length, isOpen)}
          {isOpen && g.children.map((c) => renderRow(c, canAct, false, 0, false))}
        </div>
      )
    })

  const emptyAll = activeTasks.length === 0 && historyTasks.length === 0

  return (
    <div className={embedded ? `${styles.taskFloat} ${styles.taskFloatEmbedded}` : styles.taskFloat} role="dialog" aria-label={title}>
      <div className={styles.taskFloatHead}>
        <span className={styles.taskFloatTitle}>{title}</span>
        <span className={styles.taskFloatCount}>{activeTasks.length}</span>
        <button type="button" className={styles.taskFloatClose} aria-label="收起任务列表" onClick={onClose}>✕</button>
      </div>
      {emptyAll && (
        <div className={styles.taskFloatEmpty}>当前没有任务</div>
      )}
      <div className={styles.taskFloatBody}>
        {activeGroups.length > 0 && (
          <div className={styles.taskFloatSection}>
            执行中
            <span className={styles.taskFloatSectionCount}>{activeTasks.length}</span>
          </div>
        )}
        {renderGroup(activeGroups, true)}
        {historyGroups.length > 0 && (
          <div className={styles.taskFloatSection}>
            历史任务
            <span className={styles.taskFloatSectionCount}>{historyTasks.length}</span>
          </div>
        )}
        {renderGroup(historyGroups, false)}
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

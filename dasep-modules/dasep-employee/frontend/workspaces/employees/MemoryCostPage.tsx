/**
 * P0-5 记忆面月度成本页（2026-11-03）—— 从左栏头像卡右上角九宫格入口「记忆成本」进入，
 * 与「任务板 / 会议室 / IM绑定」同级的右侧独立页。
 *
 * 数据来源：`employee/memoryCost`（后端 `dasep_audit` 里 `action LIKE 'memory/%'` 的行
 * 按月 × 员工 × 团队 × action GROUP BY；token 从 detail_json 抽）。
 *
 * 展示口径（与任务审计页 token 消耗**刻意区分**）：
 *   - 这里的 inputTokens/outputTokens 全部是 ≈3.6 字/token 的**估算值**（detail_json.estimated=true），
 *     不是供应商上报的精确 usage —— 所以每行挂「估算」徽标，表头与空态都写清楚，别让人
 *     把这两页的数字加在一起对账。
 *   - employeeId=null 且 action='memory/distill' 的行 = **主程序蒸馏桶**（host 复用员工审计
 *     通道写入的 distill-main 事件），单独挂「主程序蒸馏」徽标，避免误以为是某个员工的调用。
 *
 * 过滤：月份下拉（全部 + 数据里出现过的月份）+ action 下拉（全部 + 三类 memory/*）。
 * 纯只读，不提供任何写操作。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { MemoryCostRowWire } from './services/employee.rpc'
import { employeeDisplayName, teamDisplayName, type EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/** token 显示与任务审计页同口径（k 单位；精确值挂 title）。 */
function fmtTok(n: number): string {
  const k = n / 1000
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`
}

/** action 短名（去掉 `memory/` 前缀，长名放进 title）。 */
const ACTION_SHORT: Record<string, string> = {
  'memory/summarize': '摘要',
  'memory/distill': '蒸馏',
  'memory/retrieve': '检索',
}

function actionLabel(action: string): string {
  return ACTION_SHORT[action] ?? action
}

export default function MemoryCostPage({ rpc, employees, teams, onBack }: {
  rpc: EmployeeRpc
  /** 侧栏已加载的员工清单（employeeId → 名字；不再多打一次 RPC）。 */
  employees: EmployeeDetail[]
  teams: TeamDetail[]
  onBack: () => void
}) {
  const [rows, setRows] = useState<MemoryCostRowWire[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [monthFilter, setMonthFilter] = useState('')
  const [actionFilter, setActionFilter] = useState('')

  const load = useCallback(async () => {
    try {
      const list = await rpc.memoryCost()
      setRows(list)
      setLoadError(null)
    } catch (err) {
      setRows([])
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc])

  useEffect(() => {
    void load()
  }, [load])

  /** 数据里出现过的月份（倒序），供月份下拉。 */
  const monthOptions = useMemo(() => {
    const set = new Set((rows ?? []).map((r) => r.month))
    return Array.from(set).sort().reverse()
  }, [rows])

  /** 数据里出现过的 action，供 action 下拉。 */
  const actionOptions = useMemo(() => {
    const set = new Set((rows ?? []).map((r) => r.action))
    return Array.from(set).sort()
  }, [rows])

  const filtered = useMemo(() => {
    let list = rows ?? []
    if (monthFilter !== '') list = list.filter((r) => r.month === monthFilter)
    if (actionFilter !== '') list = list.filter((r) => r.action === actionFilter)
    return list
  }, [rows, monthFilter, actionFilter])

  /** 合计行（当前筛选下）。 */
  const totals = useMemo(() => {
    let calls = 0
    let input = 0
    let output = 0
    for (const r of filtered) {
      calls += r.calls
      input += r.inputTokens
      output += r.outputTokens
    }
    return { calls, input, output }
  }, [filtered])

  const empName = (id: string | null): string => {
    if (id === null) return ''
    const e = employees.find((x) => x.id === id)
    return e === undefined ? id : employeeDisplayName(e, id)
  }
  const teamName = (id: string | null): string => {
    if (id === null) return ''
    const t = teams.find((x) => x.id === id)
    return t === undefined ? id : teamDisplayName(t, employees)
  }

  /** employeeId=null 且 action=memory/distill → 主程序蒸馏桶（host distill-main 事件）。 */
  const isMainDistill = (r: MemoryCostRowWire): boolean => r.employeeId === null && r.action === 'memory/distill'

  /** 归属列文案：主程序桶写「主程序（distill-main）」；有员工写员工名；都没写「—」。 */
  const ownerLabel = (r: MemoryCostRowWire): string => {
    if (isMainDistill(r)) return '主程序（distill-main）'
    if (r.employeeId !== null) return empName(r.employeeId)
    return '—'
  }

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={`${styles.chatHead} ${styles.boardHead}`}>
        <button type="button" className={styles.pubHeadBtn} onClick={onBack}>
          ← 返回
        </button>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['chart']}</span>
        <span className={styles.boardTitle}>记忆成本</span>
        <span className={styles.rlistMeta}>
          {rows === null ? '加载中…' : `共 ${rows.length} 行 · 筛选 ${filtered.length} 行`}
        </span>
      </div>

      {/* 工具栏：月份 + action 两个下拉（与常驻职责页同款控件） */}
      <div className={styles.boardToolbar}>
        <select
          className={styles.boardTargetSelect}
          value={monthFilter}
          onChange={(e) => setMonthFilter(e.target.value)}
          aria-label="按月份筛选"
        >
          <option value="">全部月份</option>
          {monthOptions.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <select
          className={styles.boardTargetSelect}
          value={actionFilter}
          onChange={(e) => setActionFilter(e.target.value)}
          aria-label="按记忆动作筛选"
        >
          <option value="">全部动作</option>
          {actionOptions.map((a) => (
            <option key={a} value={a}>{a}（{actionLabel(a)}）</option>
          ))}
        </select>
        <span className={styles.rlistMeta} title="记忆面 LLM 调用无供应商 usage，token 按 ≈3.6 字/token 估算；与任务审计页的供应商精确 token 不是同一口径，不要相加">
          单位 token（估算值 · ≈3.6 字/token）
        </span>
      </div>

      {loadError !== null && <div className={styles.chatError}>加载失败：{loadError}</div>}

      <div className={styles.rlistSection}>
        <div className={styles.rlistWrap}>
          <div className={styles.rlistTable}>
            <div className={`${styles.rlistRow} ${styles.rlistHeadRow}`}>
              <span className={styles.rlistCellTime}>月份</span>
              <span className={styles.rlistCellName}>动作</span>
              <span className={styles.rlistCellEmp}>归属</span>
              <span className={styles.rlistCellRule}>群聊</span>
              <span className={styles.rlistCellRuns}>调用次数</span>
              <span className={styles.rlistCellTime}>输入/tok</span>
              <span className={styles.rlistCellTime}>输出/tok</span>
              <span className={styles.rlistCellStatus}>标注</span>
            </div>
            {rows === null && <div className={styles.boardState}>加载中…</div>}
            {rows !== null && filtered.length === 0 && (
              <div className={styles.boardState}>
                {rows.length === 0
                  ? '还没有记忆面成本记录 —— 员工跑过摘要 / 蒸馏 / 检索之后，这里会按月聚合。'
                  : '当前筛选下没有匹配的记录。'}
              </div>
            )}
            {filtered.map((r, idx) => {
              const mainDistill = isMainDistill(r)
              return (
                <div key={`${r.month}|${r.employeeId ?? 'null'}|${r.teamId ?? 'null'}|${r.action}|${idx}`} className={styles.rlistRow}>
                  <span className={styles.rlistCellTime}>{r.month}</span>
                  <span className={styles.rlistCellName} title={r.action}>
                    <span className={styles.rlistNameText}>{actionLabel(r.action)}</span>
                    <span className={styles.rlistBadge}>{r.action.replace(/^memory\//, '')}</span>
                  </span>
                  <span className={styles.rlistCellEmp} title={mainDistill ? 'host 主程序复用员工审计通道写入的 distill-main 事件' : (r.employeeId ?? '')}>
                    {ownerLabel(r)}
                  </span>
                  <span className={styles.rlistCellRule} title={r.teamId ?? ''}>
                    {r.teamId === null ? '—' : teamName(r.teamId)}
                  </span>
                  <span className={styles.rlistCellRuns}>{r.calls}</span>
                  <span className={styles.rlistCellTime} title={r.inputTokens.toLocaleString()}>
                    {fmtTok(r.inputTokens)}
                  </span>
                  <span className={styles.rlistCellTime} title={r.outputTokens.toLocaleString()}>
                    {fmtTok(r.outputTokens)}
                  </span>
                  <span className={styles.rlistCellStatus}>
                    <span className={styles.badgeActive} title="记忆面 LLM 无供应商 usage，按 ≈3.6 字/token 估算">估算</span>
                    {mainDistill && (
                      <span className={styles.badgeDisabled} title="host 主程序蒸馏桶（distill-main），非员工触发">主程序蒸馏</span>
                    )}
                  </span>
                </div>
              )
            })}
            {filtered.length > 0 && (
              <div className={`${styles.rlistRow} ${styles.rlistHeadRow}`}>
                <span className={styles.rlistCellTime}>合计</span>
                <span className={styles.rlistCellName}>—</span>
                <span className={styles.rlistCellEmp}>—</span>
                <span className={styles.rlistCellRule}>—</span>
                <span className={styles.rlistCellRuns}>{totals.calls}</span>
                <span className={styles.rlistCellTime} title={totals.input.toLocaleString()}>
                  {fmtTok(totals.input)}
                </span>
                <span className={styles.rlistCellTime} title={totals.output.toLocaleString()}>
                  {fmtTok(totals.output)}
                </span>
                <span className={styles.rlistCellStatus}>—</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  )
}

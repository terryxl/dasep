/**
 * 常驻职责（Routine）管理面板（G1，2026-11-01）。
 *
 * 入口：员工行「…」→「常驻职责」。
 *
 * ## 为什么单独一个面板而不是塞进员工设置弹窗
 *
 * 「设置」弹窗是**改属性**（模型/权限/工作空间，一改即存）；职责是**增删一组对象**，
 * 有列表、有启停、有自己的表单。塞在一起会让「点开设置」变成一个不知道该按哪个按钮的迷宫。
 *
 * ## 表单刻意的取舍
 *
 * 频率只给三种（每天 / 每周 / 每隔 N 小时），不复刻自动化的完整频率编辑器：
 * 常驻职责的真实用法是「每天几点做件事」「每周几做件事」「隔几小时看一眼」，
 * 年/双周/单次这些在职责场景里几乎不出现。少三种选项，少一半填错的机会。
 * 需要更复杂排期的人应该建一条「自动化」，那是另一条产品线。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { EmployeeRpc, RoutineWire, RoutineEventKindWire, RoutineFrequencyWire } from './shared'
import styles from './employees.module.scss'

/** 周几（0=周一 … 6=周日，与后端 Weekday 同口径）。 */
const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const

/** 事件类型 → 人话。 */
const EVENT_OPTIONS: readonly { value: RoutineEventKindWire; label: string }[] = [
  { value: 'task.completed', label: '任务完成时' },
  { value: 'task.cancelled', label: '任务被叫停时' },
  { value: 'meeting.closed', label: '会议收会时' },
]

/** 频率编辑模式（表单里的三选一，映射到完整的 Frequency）。 */
type FreqMode = 'daily' | 'weekly' | 'interval'

/** 表单草稿。 */
interface Draft {
  id: string | null
  name: string
  prompt: string
  triggerType: 'schedule' | 'event'
  freqMode: FreqMode
  time: string
  weekdays: number[]
  intervalHours: string
  eventKind: RoutineEventKindWire
  enabled: boolean
}

function emptyDraft(): Draft {
  return {
    id: null,
    name: '',
    prompt: '',
    triggerType: 'schedule',
    freqMode: 'daily',
    time: '09:00',
    weekdays: [0, 1, 2, 3, 4],
    intervalHours: '2',
    eventKind: 'task.completed',
    enabled: true,
  }
}

/** 从已存在的职责回填草稿（编辑）。 */
function draftOf(r: RoutineWire): Draft {
  const f = r.frequency
  const mode: FreqMode = f === null ? 'daily' : f.mode === 'interval' ? 'interval' : f.kind === 'weekly' ? 'weekly' : 'daily'
  return {
    id: r.id,
    name: r.name,
    prompt: r.prompt,
    triggerType: r.triggerType,
    freqMode: mode,
    time: f?.time !== undefined && f.time !== '' ? f.time : '09:00',
    weekdays: f?.weekdays !== undefined && f.weekdays.length > 0 ? [...f.weekdays] : [0, 1, 2, 3, 4],
    intervalHours: f?.intervalHours !== undefined && f.intervalHours !== '' ? f.intervalHours : '2',
    eventKind: r.eventKind ?? 'task.completed',
    enabled: r.enabled,
  }
}

/** 草稿 → Frequency（后端契约的完整形状；未用到的字段给安全缺省）。 */
function frequencyOf(d: Draft): RoutineFrequencyWire {
  const base: RoutineFrequencyWire = {
    mode: 'cycle',
    kind: 'daily',
    time: d.time,
    weekdays: [],
    monthlyDay: '1',
    month: '1',
    day: '1',
    onceAt: '',
    intervalHours: d.intervalHours,
  }
  if (d.freqMode === 'interval') return { ...base, mode: 'interval' }
  if (d.freqMode === 'weekly') return { ...base, kind: 'weekly', weekdays: d.weekdays }
  return base
}

/** 「每天 09:00 / 每周一、三 09:00 / 每 2 小时」的人话。 */
function describeFrequency(r: RoutineWire): string {
  if (r.triggerType === 'event') {
    return EVENT_OPTIONS.find((o) => o.value === r.eventKind)?.label ?? '事件触发'
  }
  const f = r.frequency
  if (f === null) return '未设频率'
  if (f.mode === 'interval') {
    const h = Number(f.intervalHours)
    return `每 ${Number.isFinite(h) && h > 0 ? h : 1} 小时`
  }
  if (f.kind === 'weekly') {
    const days = f.weekdays.length === 0 ? '每天' : `每周${f.weekdays.map((w) => WEEKDAY_LABELS[w] ?? '?').join('、')}`
    return `${days} ${f.time}`
  }
  if (f.kind === 'monthly') return `每月 ${f.monthlyDay} 日 ${f.time}`
  if (f.kind === 'once') return f.onceAt === '' ? '单次（未设时间）' : `单次 ${f.onceAt.replace('T', ' ')}`
  return `每天 ${f.time}`
}

/** 下次触发的本地时间（不显示年份，太远的时间给「—」）。 */
function formatNext(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function RoutinePanel({ employeeId, employeeName, rpc, onClose }: {
  employeeId: string
  employeeName: string
  rpc: EmployeeRpc
  onClose: () => void
}) {
  const [rows, setRows] = useState<RoutineWire[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  /** 表单内校验提示（与列表级 error 分开：一个表单填错不该把整个面板标红）。 */
  const [formError, setFormError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const list = await rpc.routineList(employeeId)
      setRows(list)
      setError(null)
    } catch (err) {
      setRows([])
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, employeeId])

  useEffect(() => {
    void load()
  }, [load])

  /** 启停：先本地乐观更新，失败再回滚（开关要跟手，不能等一次 RPC）。 */
  const toggle = async (r: RoutineWire) => {
    setRows((prev) => prev?.map((x) => (x.id === r.id ? { ...x, enabled: !x.enabled } : x)) ?? prev)
    try {
      const updated = await rpc.routineToggle(r.id, !r.enabled)
      setRows((prev) => prev?.map((x) => (x.id === updated.id ? updated : x)) ?? prev)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await load()
    }
  }

  const remove = async (r: RoutineWire) => {
    if (!window.confirm(`删除职责「${r.name}」？\n\n只删这条职责定义，已发生的对话和执行结果都留在会话里。`)) return
    try {
      await rpc.routineRemove(r.id)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const submit = async () => {
    if (draft === null || busy) return
    setBusy(true)
    setFormError(null)
    try {
      const name = draft.name.trim()
      const prompt = draft.prompt.trim()
      if (name === '') throw new Error('给这条职责起个名字')
      if (prompt === '') throw new Error('写清「要做什么」——员工被叫醒后只看这段')
      if (draft.triggerType === 'schedule' && draft.freqMode === 'weekly' && draft.weekdays.length === 0) {
        throw new Error('每周至少选一天')
      }
      await rpc.routineUpsert({
        ...(draft.id === null ? {} : { id: draft.id }),
        employeeId,
        name,
        prompt,
        triggerType: draft.triggerType,
        frequency: draft.triggerType === 'schedule' ? frequencyOf(draft) : null,
        validity: { longTerm: true, start: '', end: '' },
        eventKind: draft.triggerType === 'event' ? draft.eventKind : null,
        enabled: draft.enabled,
      })
      setDraft(null)
      await load()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const count = useMemo(() => (rows ?? []).filter((r) => r.enabled).length, [rows])

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialogWizard} role="dialog" aria-modal="true" aria-label="常驻职责">
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>常驻职责 · {employeeName}</span>
          <button className={styles.dlgClose} type="button" aria-label="关闭" onClick={onClose}>✕</button>
        </div>

        <div className={styles.dlgNote}>
          职责 = 「没人发话时，这个员工该自己干什么」。定时按点醒（每天几点 / 每周几 / 隔几小时），
          事件按事醒（任务完成、任务被叫停、会议收会）。被叫醒后它会接着聊自己的主线会话，
          带着既有记忆和上下文干活。现有 {rows === null ? '…' : rows.length} 条，启用中 {count} 条。
        </div>

        {error !== null && <div className={styles.chatError}>{error}</div>}

        {rows === null ? (
          <div className={styles.rtEmpty}>加载中…</div>
        ) : rows.length === 0 ? (
          <div className={styles.rtEmpty}>还没有常驻职责。点下面的「新建职责」，先给它一件固定要办的事。</div>
        ) : (
          <div className={styles.rtList}>
            {rows.map((r) => (
              <div key={r.id} className={styles.rtRow}>
                <div className={styles.rtRowMain}>
                  <div className={styles.rtNameRow}>
                    <span className={styles.rtName}>{r.name}</span>
                    <span className={styles.rtBadge}>{r.triggerType === 'schedule' ? '定时' : '事件'}</span>
                    {!r.enabled && <span className={styles.rtBadgeOff}>已暂停</span>}
                  </div>
                  <div className={styles.rtMeta}>
                    {describeFrequency(r)}
                    {r.triggerType === 'schedule' && r.enabled ? ` · 下次 ${formatNext(r.nextRunAt)}` : ''}
                    {r.runCount > 0 ? ` · 已唤醒 ${r.runCount} 次` : ''}
                    {r.lastError !== null ? ` · 上次失败：${r.lastError}` : ''}
                  </div>
                </div>
                <div className={styles.rtActions}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={r.enabled}
                    aria-label={r.enabled ? '暂停' : '启用'}
                    className={r.enabled ? `${styles.rtSw} ${styles.rtSwOn}` : styles.rtSw}
                    onClick={() => void toggle(r)}
                  />
                  <button type="button" className={styles.rtMini} onClick={() => { setFormError(null); setDraft(draftOf(r)) }}>
                    编辑
                  </button>
                  <button type="button" className={styles.rtMiniDanger} onClick={() => void remove(r)}>
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {draft === null ? (
          <div className={styles.dialogActions}>
            <button className={styles.btnGhost} type="button" onClick={onClose}>关闭</button>
            <button className={styles.btnPrimary} type="button" onClick={() => { setFormError(null); setDraft(emptyDraft()) }}>
              新建职责
            </button>
          </div>
        ) : (
          <div className={styles.rtForm}>
            <div className={styles.rtFormTitle}>{draft.id === null ? '新建职责' : '编辑职责'}</div>

            <label className={styles.rtField}>
              <span className={styles.rtFieldLabel}>职责名（列表里显示，一眼能认出是什么事）</span>
              <input
                className={styles.dialogInput}
                value={draft.name}
                placeholder="如：每天早上出选题"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>

            <label className={styles.rtField}>
              <span className={styles.rtFieldLabel}>要做什么（员工被叫醒后只看这段，写成一句能直接照做的指令）</span>
              <textarea
                className={styles.rtTextarea}
                value={draft.prompt}
                rows={3}
                placeholder="如：翻一遍群聊任务板和昨天群聊，列 3 个今天可以开做的选题，直接发到群聊里，不要问我。"
                onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
              />
            </label>

            <div className={styles.rtField}>
              <span className={styles.rtFieldLabel}>什么时候叫醒它</span>
              <div className={styles.rtSeg}>
                <button
                  type="button"
                  className={draft.triggerType === 'schedule' ? `${styles.rtSegItem} ${styles.rtSegOn}` : styles.rtSegItem}
                  onClick={() => setDraft({ ...draft, triggerType: 'schedule' })}
                >
                  按点（定时）
                </button>
                <button
                  type="button"
                  className={draft.triggerType === 'event' ? `${styles.rtSegItem} ${styles.rtSegOn}` : styles.rtSegItem}
                  onClick={() => setDraft({ ...draft, triggerType: 'event' })}
                >
                  按事（事件）
                </button>
              </div>
            </div>

            {draft.triggerType === 'schedule' ? (
              <>
                <div className={styles.rtField}>
                  <span className={styles.rtFieldLabel}>频率</span>
                  <div className={styles.rtSeg}>
                    {([['daily', '每天'], ['weekly', '每周'], ['interval', '每隔几小时']] as const).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        className={draft.freqMode === v ? `${styles.rtSegItem} ${styles.rtSegOn}` : styles.rtSegItem}
                        onClick={() => setDraft({ ...draft, freqMode: v })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {draft.freqMode === 'interval' ? (
                  <label className={styles.rtField}>
                    <span className={styles.rtFieldLabel}>每隔几小时（可以填小数，如 0.5 = 半小时）</span>
                    <input
                      className={styles.dialogInput}
                      value={draft.intervalHours}
                      inputMode="decimal"
                      onChange={(e) => setDraft({ ...draft, intervalHours: e.target.value })}
                    />
                  </label>
                ) : (
                  <label className={styles.rtField}>
                    <span className={styles.rtFieldLabel}>时间（本机时区）</span>
                    <input
                      className={styles.dialogInput}
                      type="time"
                      value={draft.time}
                      onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                    />
                  </label>
                )}

                {draft.freqMode === 'weekly' && (
                  <div className={styles.rtField}>
                    <span className={styles.rtFieldLabel}>哪几天</span>
                    <div className={styles.rtDays}>
                      {WEEKDAY_LABELS.map((label, idx) => {
                        const on = draft.weekdays.includes(idx)
                        return (
                          <button
                            key={label}
                            type="button"
                            className={on ? `${styles.rtDay} ${styles.rtDayOn}` : styles.rtDay}
                            onClick={() =>
                              setDraft({
                                ...draft,
                                weekdays: on ? draft.weekdays.filter((w) => w !== idx) : [...draft.weekdays, idx].sort((a, b) => a - b),
                              })
                            }
                          >
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className={styles.dlgNote}>
                  定时职责靠 DSH 进程在跑才会触发：程序关着不会跑，下次打开按「逾期补偿窗口」决定要不要补。
                </div>
              </>
            ) : (
              <label className={styles.rtField}>
                <span className={styles.rtFieldLabel}>什么事件发生时叫醒它</span>
                <select
                  className={styles.dialogInput}
                  value={draft.eventKind}
                  onChange={(e) => setDraft({ ...draft, eventKind: e.target.value as RoutineEventKindWire })}
                >
                  {EVENT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </label>
            )}

            {formError !== null && <div className={styles.chatError}>{formError}</div>}

            <div className={styles.dialogActions}>
              <button className={styles.btnGhost} type="button" disabled={busy} onClick={() => setDraft(null)}>
                取消
              </button>
              <button className={styles.btnPrimary} type="button" disabled={busy} onClick={() => void submit()}>
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

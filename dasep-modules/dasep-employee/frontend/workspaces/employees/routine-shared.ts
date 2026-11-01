/**
 * 常驻职责（Routine）**列表页 / 编辑页共用**的常量与纯函数（2026-11-01 改版抽出）。
 *
 * 为什么独立成文件而不是留在页面里：列表页要「读」职责（把 frequency 翻成人话、格式化下次触发），
 * 编辑页要「写」职责（草稿 ↔ Frequency 互转）。两边各写一份必然漂移 —— 比如列表说「每周一、三 09:00」
 * 而编辑页回填成「每天 09:00」，用户会以为保存把配置弄丢了。
 *
 * 频率只给三种（每天 / 每周 / 每隔 N 小时），不复刻自动化的完整频率编辑器：常驻职责的真实用法是
 * 「每天几点做件事」「每周几做件事」「隔几小时看一眼」，年/双周/单次在职责场景里几乎不出现。
 * 需要更复杂排期的人应该建一条「自动化」，那是另一条产品线。
 */
import type { RoutineEventKindWire, RoutineFrequencyWire, RoutineWire } from './services/employee.rpc'

/** 周几（0=周一 … 6=周日，与后端 Weekday 同口径）。 */
export const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const

/** 事件类型 → 人话。 */
export const EVENT_OPTIONS: readonly { value: RoutineEventKindWire; label: string }[] = [
  { value: 'task.completed', label: '任务完成时' },
  { value: 'task.cancelled', label: '任务被叫停时' },
  { value: 'meeting.closed', label: '会议收会时' },
]

/** 频率编辑模式（表单里的三选一，映射到完整的 Frequency）。 */
export type FreqMode = 'daily' | 'weekly' | 'interval'

/** 表单草稿（新建与编辑共用同一形状；id = null 即新建）。 */
export interface Draft {
  id: string | null
  /** 归属员工：新建时由「从哪个员工点进来」预填，也可以改成别人。 */
  employeeId: string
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

/** 新建草稿：默认「每天 09:00、工作日」是最常见的一条，省掉两次点击。 */
export function emptyDraft(employeeId: string): Draft {
  return {
    id: null,
    employeeId,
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
export function draftOf(r: RoutineWire): Draft {
  const f = r.frequency
  const mode: FreqMode = f === null ? 'daily' : f.mode === 'interval' ? 'interval' : f.kind === 'weekly' ? 'weekly' : 'daily'
  return {
    id: r.id,
    employeeId: r.employeeId,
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
export function frequencyOf(d: Draft): RoutineFrequencyWire {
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

/** 「每天 09:00 / 每周一、三 09:00 / 每 2 小时 / 任务完成时」的人话（列表与表单摘要共用）。 */
export function describeFrequency(r: Pick<RoutineWire, 'triggerType' | 'eventKind' | 'frequency'>): string {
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
export function formatNext(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

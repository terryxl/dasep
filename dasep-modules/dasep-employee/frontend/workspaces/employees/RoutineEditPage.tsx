/**
 * 常驻职责（Routine）**新建 / 编辑页**（2026-11-01 改版：弹窗 → 独立页）。
 *
 * 版式对齐「新建数字员工」页（用户口径：所有风格参考任务板）：头部「← 返回」+ 标题 +
 * **右上角「保存」**（主按钮不再放底部），表单**满宽**纵向排列（不再套 560px 卡片）。
 * 没有弹窗、没有内嵌列表；保存成功直接回列表页。
 *
 * 一个员工可有多条职责：入口从列表页「＋ 创建职责」进来（带当前筛的员工预填），
 * 所以「归属员工」是个可改的下拉，不是写死的上下文。
 *
 * 校验留在本页（后端也校验，但表单要就地告诉人哪一格填错）：
 *   - 名字必填：列表按名字认人；
 *   - 指令必填：员工被叫醒后**只看这段**，空着叫醒它等于白跑一轮；
 *   - 每周至少一天。
 */
import { useState } from 'react'
import { toast } from '@dasep-ai/component'
import type { EmployeeDetail } from '@domain/index'
import type { RoutineEventKindWire, RoutineWire } from './services/employee.rpc'
import { employeeDisplayName, type EmployeeRpc } from './shared'
import {
  EVENT_OPTIONS,
  WEEKDAY_LABELS,
  describeFrequency,
  draftOf,
  emptyDraft,
  frequencyOf,
  type Draft,
} from './routine-shared'
import styles from './employees.module.scss'

export default function RoutineEditPage({ rpc, employees, edit, presetEmployeeId, onBack, onSaved }: {
  rpc: EmployeeRpc
  employees: EmployeeDetail[]
  /** 编辑目标（null = 新建）。 */
  edit: RoutineWire | null
  /** 新建时的预填员工（从某个员工「…」或列表筛选带进来）。 */
  presetEmployeeId?: string | null
  onBack: () => void
  /** 保存成功：回到列表页（列表重新挂载即重新拉取）。 */
  onSaved: (message: string) => void
}) {
  const [draft, setDraft] = useState<Draft>(() =>
    edit !== null
      ? draftOf(edit)
      : emptyDraft(presetEmployeeId ?? employees[0]?.id ?? ''),
  )
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const isEdit = draft.id !== null

  const submit = async () => {
    if (busy) return
    setError(null)
    const name = draft.name.trim()
    const prompt = draft.prompt.trim()
    if (draft.employeeId === '') {
      setError('先选一个数字员工——职责是挂在员工身上的')
      return
    }
    if (name === '') {
      setError('给这条职责起个名字（列表里靠它认是哪件事）')
      return
    }
    if (prompt === '') {
      setError('写清「要做什么」——员工被叫醒后只看这段')
      return
    }
    if (draft.triggerType === 'schedule' && draft.freqMode === 'weekly' && draft.weekdays.length === 0) {
      setError('每周至少选一天')
      return
    }
    if (draft.triggerType === 'schedule' && draft.freqMode === 'interval') {
      const h = Number(draft.intervalHours)
      if (!Number.isFinite(h) || h <= 0) {
        setError('「每隔几小时」要填正数（可填小数，如 0.5 = 半小时）')
        return
      }
    }
    setBusy(true)
    try {
      await rpc.routineUpsert({
        ...(draft.id === null ? {} : { id: draft.id }),
        employeeId: draft.employeeId,
        name,
        prompt,
        triggerType: draft.triggerType,
        frequency: draft.triggerType === 'schedule' ? frequencyOf(draft) : null,
        validity: { longTerm: true, start: '', end: '' },
        eventKind: draft.triggerType === 'event' ? draft.eventKind : null,
        enabled: draft.enabled,
      })
      onSaved(`${isEdit ? '已保存职责' : '已创建职责'}「${name}」`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      toast(`${isEdit ? '保存' : '创建'}职责失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  /** 员工下拉标签：统一展示名 `昵称（名字）`（与左栏/聊天/@ 候选同口径）。 */
  const empLabel = (e: EmployeeDetail): string => employeeDisplayName(e, e.id)

  /** 右侧摘要：把当前草稿翻成一句人话，填的时候就知道「到底几点会响」。 */
  const summary = describeFrequency({
    triggerType: draft.triggerType,
    eventKind: draft.triggerType === 'event' ? draft.eventKind : null,
    frequency: draft.triggerType === 'schedule' ? frequencyOf(draft) : null,
  })

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack} disabled={busy}>← 返回</button>
        <span className={styles.pubHeadTitle}>{isEdit ? '编辑职责' : '创建职责'}</span>
        <button type="button" className={styles.headAction} disabled={busy} onClick={() => void submit()}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>

      {/* 表单主体：满宽纵向（与「新建数字员工」页同口径），高度不足时自身滚动 */}
      <div className={styles.pageForm}>
        <div className={[styles.pubCard, styles.pubCardWide].join(' ')}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>归属员工</span>
            <select
              className={styles.pubSelect}
              value={draft.employeeId}
              disabled={isEdit}
              title={isEdit ? '职责已挂在某个员工身上；换人请删掉重建（避免历史流水错挂）' : undefined}
              onChange={(e) => setDraft({ ...draft, employeeId: e.target.value })}
            >
              {draft.employeeId === '' && <option value="">选择数字员工…</option>}
              {employees.filter((e) => e.status === 'active').map((e) => (
                <option key={e.id} value={e.id}>{empLabel(e)}</option>
              ))}
            </select>
          </label>

          <label className={styles.pubField}>
            <span className={styles.pubLabel}>职责名</span>
            <input
              className={styles.pubInput}
              value={draft.name}
              placeholder="如：每天早上出选题"
              autoFocus
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>

          <label className={styles.pubField}>
            <span className={styles.pubLabel}>要做什么（员工被叫醒后只看这段，写成一句能直接照做的指令）</span>
            <textarea
              className={styles.pubTextarea}
              rows={4}
              value={draft.prompt}
              placeholder="如：翻一遍群聊任务板和昨天群聊，列 3 个今天可以开做的选题，直接发到群聊里，不要问我。"
              onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
            />
          </label>

          <div className={styles.pubField}>
            <span className={styles.pubLabel}>什么时候叫醒它 · 当前：{summary}</span>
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
              <div className={styles.pubField}>
                <span className={styles.pubLabel}>频率</span>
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
                <label className={styles.pubField}>
                  <span className={styles.pubLabel}>每隔几小时（可填小数，如 0.5 = 半小时）</span>
                  <input
                    className={styles.pubInput}
                    value={draft.intervalHours}
                    inputMode="decimal"
                    onChange={(e) => setDraft({ ...draft, intervalHours: e.target.value })}
                  />
                </label>
              ) : (
                <label className={styles.pubField}>
                  <span className={styles.pubLabel}>时间（本机时区）</span>
                  <input
                    className={styles.pubInput}
                    type="time"
                    value={draft.time}
                    onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                  />
                </label>
              )}

              {draft.freqMode === 'weekly' && (
                <div className={styles.pubField}>
                  <span className={styles.pubLabel}>哪几天</span>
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
                              weekdays: on
                                ? draft.weekdays.filter((w) => w !== idx)
                                : [...draft.weekdays, idx].sort((a, b) => a - b),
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

              {/* 引导：给一条真实可用的例子，一键套用（只在新建时给按钮，编辑态怕覆盖已有内容） */}
              {!isEdit && (
                <div className={styles.pubExample}>
                  <div className={styles.pubExampleHead}>照这个写就对了（示例，点右下角可一键套用）</div>
                  <div className={styles.pubExampleRow}>
                    <span className={styles.pubExampleKey}>职责名</span>
                    <span>每日选题播报</span>
                  </div>
                  <div className={styles.pubExampleRow}>
                    <span className={styles.pubExampleKey}>要做什么</span>
                    <span>
                      翻一遍团队任务板和昨天的群聊，挑 3 个今天就能开做的选题；每个写清一句卖点 + 第一步动作，
                      直接发到群里，不用问我。
                    </span>
                  </div>
                  <div className={styles.pubExampleRow}>
                    <span className={styles.pubExampleKey}>什么时候</span>
                    <span>每天 09:00（程序没开的那天不跑，下次打开按补偿窗口决定）</span>
                  </div>
                  <div className={styles.pubExampleFoot}>
                    <button
                      type="button"
                      className={styles.pubExampleBtn}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          triggerType: 'schedule',
                          freqMode: 'daily',
                          time: '09:00',
                          name: '每日选题播报',
                          prompt:
                            '翻一遍团队任务板和昨天的群聊，挑 3 个今天就能开做的选题；每个写清一句卖点 + 第一步动作，直接发到群里，不用问我。',
                        })
                      }
                    >
                      填入这个例子
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <label className={styles.pubField}>
              <span className={styles.pubLabel}>什么事件发生时叫醒它</span>
              <select
                className={styles.pubSelect}
                value={draft.eventKind}
                onChange={(e) => setDraft({ ...draft, eventKind: e.target.value as RoutineEventKindWire })}
              >
                {EVENT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
          )}

          <label className={styles.pubPlanToggle}>
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
            创建后立即生效（取消勾选 = 先存成暂停，稍后再开）
          </label>

          {error !== null && <div className={styles.chatError}>{error}</div>}
        </div>
      </div>
    </aside>
  )
}

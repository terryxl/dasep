/**
 * 发布任务页（2026-10-30 改版）—— **完全独立**的页面组件：
 * 自己拉数据（teamList / employeeList），自带 aside 容器；由 Employees.tsx 顶层切换挂载。
 *
 * 与聊天窗口 @指派同一条链路（S26 拍板）：create（owner=被指派人）→ claim（指派即认领）
 * → dispatchTask（mailbox 投喂进员工会话）。差别只在入口：
 *   - 指定**群聊** → 只落板待认领，由调度者（Lead）后续分派；
 *   - 指定**数字员工** → 指派即认领并投喂进其会话。
 *
 * 另保留 S15 目标拆解：勾选「拆解为多个子任务」后，描述按编号/换行拆成串行子任务 DAG。
 */
import { useEffect, useState } from 'react'
import { toast } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TaskPublishPage({ rpc, onBack, onPublished }: {
  rpc: EmployeeRpc
  onBack: () => void
  /** 发布成功（已落板/已派发/已拆解）：顶层切回任务板列表页（列表自取数据会看到新任务）。 */
  onPublished: (message: string) => void
}) {
  const [teams, setTeams] = useState<TeamDetail[] | null>(null)
  const [employees, setEmployees] = useState<EmployeeDetail[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  /** 目标（群聊或员工）：'team:<id>' / 'emp:<id>'；空 = 未选。 */
  const [target, setTarget] = useState('')
  const [planMode, setPlanMode] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    Promise.all([rpc.teamList(), rpc.employeeList()])
      .then(([t, e]) => {
        if (!alive) return
        setTeams(t)
        setEmployees(e)
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [rpc])

  const publish = async () => {
    if (busy || teams === null || title.trim() === '' || target === '') return
    setBusy(true)
    setError(null)
    try {
      // 目标编码是 `team:<id>` / `emp:<id>`，两种前缀长度不同。
      // 旧写法 slice(0,4)/slice(5) 只对 team 成立：emp 会切出 kind='emp:' 且吃掉 id 首字符，
      // 导致「指定员工」永远找不到所属群聊。按分隔符切才与编码一致。
      const sep = target.indexOf(':')
      const kind = target.slice(0, sep)
      const id = target.slice(sep + 1)
      if (planMode) {
        // 目标拆解：按编号/换行拆成串行子任务 DAG（指定员工 = 顺手派给他）
        const res = await rpc.taskPlan(
          kind === 'team' ? id : teamIdOfEmployee(id),
          description.trim() !== '' ? description.trim() : title.trim(),
          kind === 'emp' ? id : null,
        )
        onPublished(`已按目标拆解出 ${res.planCount} 个子任务（串行依赖）。`)
        return
      }
      if (kind === 'team') {
        await rpc.taskCreate({ teamId: id, title: title.trim(), description: description.trim() === '' ? null : description.trim() })
        onPublished('已发布到任务板（待认领），由调度者 Lead 分派。')
        return
      }
      // 指定员工：create（owner=该员工）→ claim → dispatch（与聊天 @指派同链路）
      const teamId = teamIdOfEmployee(id)
      const task = await rpc.taskCreate({ teamId, title: title.trim(), description: description.trim() === '' ? null : description.trim(), ownerId: id })
      await rpc.taskClaim(task.id, task.revision, id)
      // 群没显式设 Lead 时后端无法推断派发发起方 → 按「默认由内置管家担任协调者」的口径补上，
      // 否则真人直接派发会在 taskDispatch 上被「团队未设置 Lead」硬拒（任务已落板却没投喂）。
      const team = (teams ?? []).find((t) => t.id === teamId)
      // 用 `||` 而非 `??`：未设 Lead 时后端可能是 null，前端表单里是空串，两种都要回落到内置管家。
      const fromEmployeeId = team?.leadEmployeeId || (employees ?? []).find((e) => e.isBuiltin === true)?.id
      const dispatched = await rpc.taskDispatch(task.id, id, fromEmployeeId)
      const name = (employees ?? []).find((e) => e.id === id)?.name ?? id
      onPublished(dispatched.delivered
        ? `已发布并派发给「${name}」（其会话已收到）。`
        : `已发布并派发给「${name}」（暂未在线，已排队待投）。`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 表单内的红字容易被长页面盖住，同时给一条顶部 toast，保证「发布被拒」有明确可见回执
      setError(msg)
      toast(msg, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  /** 员工 → 所属第一个群聊 id（发布目标为员工时，任务要落板到某个群聊）。 */
  const teamIdOfEmployee = (employeeId: string): string => {
    for (const t of teams ?? []) {
      if (t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId)) return t.id
    }
    throw new Error('该数字员工不属于任何群聊，请先在群聊设置里添加该成员，或改选群聊作为目标。')
  }

  const canSubmit = !busy && teams !== null && title.trim() !== '' && target !== '' && (planMode ? description.trim() !== '' : true)

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
        <span className={styles.pubHeadTitle}>发布任务</span>
      </div>
      <div className={styles.pubScroll}>
        <div className={styles.pubCard}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>任务标题</span>
            <input
              className={styles.pubInput}
              value={title}
              placeholder="一句话说清要做什么（如：整理 Q4 客户回访名单）"
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void publish()
                }
              }}
              autoFocus
            />
          </label>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>{planMode ? '任务目标（拆解依据）' : '任务描述'}</span>
            <textarea
              className={styles.pubTextarea}
              rows={5}
              value={description}
              placeholder={planMode
                ? '写下总目标，按编号/换行拆分子任务：\n1. 准备物料清单\n2. 预约门店\n3. 现场推广'
                : '做什么、交付什么、有什么要求（会派给执行员工；对应聊天里 @ 时的消息原文）'}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>指定（群聊或数字员工）</span>
            <select className={styles.pubSelect} value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">选择目标…</option>
              <optgroup label="群聊">
                {(teams ?? []).map((t) => (
                  <option key={t.id} value={`team:${t.id}`}>{t.name}（落板待认领）</option>
                ))}
              </optgroup>
              <optgroup label="数字员工">
                {(employees ?? []).filter((e) => e.status === 'active').map((e) => (
                  <option key={e.id} value={`emp:${e.id}`}>{e.name}（直接派发）</option>
                ))}
              </optgroup>
            </select>
          </label>
          <label className={styles.pubPlanToggle}>
            <input type="checkbox" checked={planMode} onChange={(e) => setPlanMode(e.target.checked)} />
            按目标拆解为多个子任务（Lead 串行推进）
          </label>
          {loadError !== null && <div className={styles.chatError}>基础数据加载失败：{loadError}</div>}
          {error !== null && <div className={styles.chatError}>{error}</div>}
          <div className={styles.pubActions}>
            <button type="button" className={styles.ssnBtn} onClick={onBack} disabled={busy}>
              取消
            </button>
            <button type="button" className={styles.pubSubmit} disabled={!canSubmit} onClick={() => void publish()}>
              {busy ? '发布中…' : planMode ? '拆解并发布' : '发布'}
            </button>
          </div>
        </div>
      </div>
    </aside>
  )
}

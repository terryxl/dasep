/**
 * 新建团队表单（S9：名称 + Lead + S24 配额）—— 弹窗版与独立页版共用的唯一实现。
 *
 * 拆出来的原因：「创建团队」既保留员工 tab 的弹窗入口，又新增左侧任务 tab 的独立页入口；
 * 两处字段、校验（配额 JSON 解析）、提交动作完全一致，各写一份必然漂移，因此抽成共享表单。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额空 = 不限制。
 *
 * 本组件返回 Fragment（不额外包 DOM 层），这样塞进 .dialog（flex column + gap）时
 * 与原来的 DOM 结构逐字一致，样式零回归；独立页那侧自行用容器包裹。
 */
import { useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreateForm({ employees, rpc, onCancel, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /**
   * 「取消」按钮的动作；**不传则不渲染该按钮**——独立页（TeamCreatePanel）右上角
   * 已有 × 关闭，再放一个「取消」是重复入口，因此那侧不传。
   * 弹窗版（TeamCreateDialog）无 ×，必须传，否则遮罩层无法关闭。
   */
  onCancel?: () => void
  /** 创建成功回调（父级负责 reload / 关弹窗 / 收页面）。 */
  onCreated: () => void
}) {
  const [teamName, setTeamName] = useState('')
  const [teamLead, setTeamLead] = useState('')
  const [teamQuota, setTeamQuota] = useState('') // S24 团队配额 JSON（空 = 不限制）
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const createTeam = async () => {
    const name = teamName.trim()
    if (name === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      // S24 配额：文本 JSON 解析（脏输入 → 明确报错；空 = 不限制）
      let quota: Record<string, number> | undefined
      if (teamQuota.trim() !== '') {
        try {
          const v: unknown = JSON.parse(teamQuota)
          if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('配额必须为 JSON 对象')
          quota = v as Record<string, number>
        } catch (err) {
          setError(err instanceof Error ? `配额 JSON 无效：${err.message}` : '配额 JSON 无效')
          return
        }
      }
      await rpc.teamUpsert({ name, leadEmployeeId: teamLead || null, quota })
      onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <label className={styles.dialogLabel}>
        团队名称
        <input
          className={styles.dialogInput}
          value={teamName}
          placeholder="如：市场团队"
          onChange={(e) => setTeamName(e.target.value)}
        />
      </label>
      <label className={styles.dialogLabel}>
        Lead（协调者，可选）
        <select
          className={styles.dialogInput}
          value={teamLead}
          onChange={(e) => setTeamLead(e.target.value)}
        >
          <option value="">不设 Lead</option>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
          ))}
        </select>
      </label>
      <label className={styles.dialogLabel}>
        S24 配额（JSON，可空 = 不限制）
        <input
          className={styles.dialogInput}
          value={teamQuota}
          placeholder='{"maxMembers":5,"maxTasks":10,"maxMeetings":20}'
          onChange={(e) => setTeamQuota(e.target.value)}
        />
      </label>
      {error !== null && <div className={styles.chatError}>{error}</div>}
      <div className={styles.dialogActions}>
        {onCancel !== undefined && (
          <button
            className={styles.chatRebuild}
            type="button"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
        )}
        <button
          className={styles.chatSend}
          type="button"
          disabled={busy || teamName.trim() === ''}
          onClick={() => void createTeam()}
        >
          创建
        </button>
      </div>
    </>
  )
}

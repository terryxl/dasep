/**
 * 新建团队对话框（S9：name + lead + S24 配额）—— 从 Employees.tsx 拆出的独立组件。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额文本 JSON 解析（脏输入 → 明确报错；空 = 不限制）。
 * 创建成功后回调 onCreated（父级 reload 并关闭本弹窗）。
 */
import { useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

export default function TeamCreateDialog({ employees, rpc, onClose, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onClose: () => void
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
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="新建团队">
        <div className={styles.dialogTitle}>新建团队</div>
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
          <button
            className={styles.chatRebuild}
            type="button"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            className={styles.chatSend}
            type="button"
            disabled={busy || teamName.trim() === ''}
            onClick={() => void createTeam()}
          >
            创建
          </button>
        </div>
      </div>
    </div>
  )
}

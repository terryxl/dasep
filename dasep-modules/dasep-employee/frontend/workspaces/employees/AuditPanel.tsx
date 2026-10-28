/**
 * S24 审计报告（右侧区域视图；任务 tab「审计报告」入口打开）—— 从 Employees.tsx 拆出的独立组件。
 *
 * 员工动作双记 employeeId + 发起人 userId · 只记元信息；
 * 筛选（员工维度 / 动作）+ 查询 + 「加载更早」游标分页（before 游标降序，严格不重复）。
 * 自持全部审计查询态；挂载即加载最近一页。
 */
import { useEffect, useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { AuditRecordWire } from './services/employee.rpc'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

const AUDIT_ACTIONS = [
  'chat/send', 'mailbox/send', 'task/create', 'task/claim', 'task/complete', 'task/progress',
  'task/dispatch', 'teamChat/send', 'meeting/create', 'meeting/respond', 'meeting/vote',
  'meeting/round', 'meeting/close', 'interrupt', 'resume', 'approval/respond',
] as const

export default function AuditPanel({ employees, rpc, onClose }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  onClose: () => void
}) {
  const [auditRows, setAuditRows] = useState<AuditRecordWire[] | null>(null)
  const [auditEmp, setAuditEmp] = useState('') // 空 = 全部员工（真人动作含 user:local）
  const [auditAction, setAuditAction] = useState('') // 空 = 全部动作
  const [auditBefore, setAuditBefore] = useState<number | null>(null)
  const [auditBusy, setAuditBusy] = useState(false)
  const [auditError, setAuditError] = useState<string | null>(null)

  /** 加载审计（before=null 取最新页；否则取更早一页，严格不重复）。 */  const loadAudit = async (before: number | null) => {
    if (auditBusy) return
    setAuditBusy(true)
    setAuditError(null)
    try {
      const rows = await rpc.auditList({
        employeeId: auditEmp === '' ? undefined : auditEmp,
        action: auditAction === '' ? undefined : auditAction,
        before: before ?? undefined,
      })
      setAuditRows((prev) => (before === null ? rows : [...(prev ?? []), ...rows]))
      setAuditBefore(rows.length > 0 ? rows[rows.length - 1]!.created_at : (before ?? null))
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : String(err))
    } finally {
      setAuditBusy(false)
    }
  }

  // 挂载即加载最近一页（原 openAudit 打开时默认加载最近 50 条的语义）。
  useEffect(() => {
    void loadAudit(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">📋</span>
        <span className={styles.chatTitle}>审计报告</span>
        <button
          className={styles.chatClose}
          type="button"
          aria-label="关闭审计报告"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className={styles.chatSession}>
        <span className={styles.chatHint}>员工动作双记 employeeId + 发起人 userId · 只记元信息</span>
      </div>
      <div className={styles.auditFilters}>
        <label className={styles.dialogLabel}>
          员工维度
          <select
            className={styles.dialogInput}
            value={auditEmp}
            onChange={(e) => setAuditEmp(e.target.value)}
          >
            <option value="">全部（含真人动作）</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>{e.name}（{e.id}）</option>
            ))}
          </select>
        </label>
        <label className={styles.dialogLabel}>
          动作
          <select
            className={styles.dialogInput}
            value={auditAction}
            onChange={(e) => setAuditAction(e.target.value)}
          >
            <option value="">全部动作</option>
            {AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </label>
        <button
          className={styles.chatSend}
          type="button"
          disabled={auditBusy}
          onClick={() => { setAuditRows(null); setAuditBefore(null); void loadAudit(null) }}
        >
          查询
        </button>
      </div>
      {auditError !== null && <div className={styles.chatError}>{auditError}</div>}
      <div className={styles.auditList}>
        {auditRows === null ? (
          <div className={styles.chatHint}>加载中…</div>
        ) : auditRows.length === 0 ? (
          <div className={styles.chatHint}>无审计记录。</div>
        ) : (
          auditRows.map((r) => (
            <div key={r.id} className={styles.auditRow}>
              <span className={styles.auditTime}>{new Date(r.created_at).toLocaleString()}</span>
              <span className={styles.auditAction}>{r.action}</span>
              <span className={styles.auditTarget}>{r.target ?? '—'}</span>
              <span className={styles.auditActor}>
                {r.actorKind === 'employee' ? `员工 ${r.employeeId}` : '真人'}
              </span>
              <span className={styles.auditUser}>{r.userId}</span>
            </div>
          ))
        )}
      </div>
      {auditRows !== null && auditRows.length > 0 && (
        <button
          className={styles.chatRebuild}
          type="button"
          disabled={auditBusy || auditBefore === null}
          onClick={() => void loadAudit(auditBefore)}
        >
          加载更早
        </button>
      )}
    </aside>
  )
}

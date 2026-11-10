/**
 * 单聊工具条弹窗：修改员工运行设置（模型 / 权限 / 工作空间）—— 从 Employees.tsx 拆出的独立组件。
 * 模型走 setModel（'' = 清空跟随全局），权限/工作空间走 employeeUpsert 增量合并；
 * 保存成功后回调 onSaved（父级 reload）。
 */
import { useState } from 'react'
import type { EmployeeRpc, EmpSettingTarget } from './shared'
import { useGroupedModelOptions } from './shared'
import styles from './employees.module.scss'

export default function EmpSettingDialog({ setting, rpc, onClose, onSaved }: {
  setting: EmpSettingTarget
  rpc: EmployeeRpc
  onClose: () => void
  onSaved: () => void
}) {
  const [val, setVal] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 模型下拉选项：弹窗挂载时才直读 DSH 模型目录（失败降级为空 → 仅显示默认）。
  const modelGroups = useGroupedModelOptions()

  const title =
    setting.field === 'model' ? '修改模型' : setting.field === 'sandbox' ? '修改权限（Sandbox）' : '修改工作空间（Memory Scope）'

  /** 保存：模型走 setModel，权限/工作空间走 employeeUpsert 增量合并。 */
  const save = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (setting.field === 'model') {
        await rpc.setModel(setting.employeeId, val.trim())
      } else if (setting.field === 'sandbox') {
        await rpc.employeeUpsert({ id: setting.employeeId, name: setting.name, sandboxMode: val as 'workspace-write' | 'read-only' | 'none' })
      } else {
        await rpc.employeeUpsert({ id: setting.employeeId, name: setting.name, memoryScope: val.trim() === '' ? null : val.trim() })
      }
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="修改员工设置">
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>{title}</span>
          <button className={styles.dlgClose} type="button" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <label className={styles.dialogLabel}>
          {setting.field === 'model' ? '模型（留空 = 默认，跟随全局设置）'
            : setting.field === 'sandbox' ? '权限模式（创建员工时已默认，可改）'
            : 'Memory Scope（创建员工时已默认，可改；空 = 不限定）'}
          {setting.field === 'model' ? (
            <select
              className={styles.dialogInput}
              value={val}
              onChange={(e) => setVal(e.target.value)}
            >
              <option value="">默认（跟随设置）</option>
              {modelGroups.map((g) => (
                <optgroup key={g.provider} label={g.provider}>
                  {g.options.map((o) => (
                    <option key={o.key} value={o.key}>{o.model}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          ) : setting.field === 'sandbox' ? (
            <select
              className={styles.dialogInput}
              value={val}
              onChange={(e) => setVal(e.target.value)}
            >
              <option value="workspace-write">workspace-write（可写工作目录）</option>
              <option value="read-only">read-only（只读）</option>
              <option value="none">none（无权限）</option>
            </select>
          ) : (
            <input
              className={styles.dialogInput}
              value={val}
              placeholder="如：team-marketing（可留空）"
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
              }}
            />
          )}
        </label>
        {error !== null && <div className={styles.chatError}>{error}</div>}
        <div className={styles.dialogActions}>
          <button className={styles.btnGhost} type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className={styles.btnPrimary} type="button" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

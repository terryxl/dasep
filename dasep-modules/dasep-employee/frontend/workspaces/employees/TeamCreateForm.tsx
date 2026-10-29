/**
 * 新建团队表单（S9：名称 + Lead + S24 配额）—— 弹窗版与独立页版共用的唯一实现。
 *
 * 拆出来的原因：「创建团队」既保留员工 tab 的弹窗入口，又新增左侧任务 tab 的独立页入口；
 * 两处字段、校验（配额 JSON 解析）、提交动作完全一致，各写一份必然漂移，因此抽成共享表单。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额空 = 不限制。
 *
 * 单实现双载体：状态与提交收敛成 `useTeamCreate` hook，字段收敛成 `TeamCreateFields`，
 * 因此**按钮位置由载体自己决定**——
 *   • 弹窗版（TeamCreateDialog）：按钮留在底部 .dialogActions（含「取消」，弹窗无 ×）；
 *   • 独立页版（TeamCreatePanel）：按钮放进头部标题行右侧（.headAction，与「新建数字员工」同款）。
 * 两处都调同一个 submit()，字段校验与配额解析不会因载体不同而漂移。
 */
import { useEffect, useRef, useState } from 'react'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/** 团队创建表单的状态 + 动作（两种载体共用；按钮位置由载体决定）。 */
export interface TeamCreateState {
  teamName: string
  setTeamName: (v: string) => void
  teamLead: string
  setTeamLead: (v: string) => void
  teamQuota: string
  setTeamQuota: (v: string) => void
  /** 团队工作空间（绝对路径，可空 = 不限定；2026-10-29 起成员任务会话以它为 cwd）。 */
  teamWorkspace: string
  setTeamWorkspace: (v: string) => void
  /** 提交中（按钮禁用 / 文案不变）。 */
  busy: boolean
  /** 提交报错（配额 JSON 解析失败 / 服务端校验失败）。 */
  error: string | null
  /** 是否可提交（名称非空且未在提交中）——载体拿它控制按钮 disabled。 */
  canSubmit: boolean
  submit: () => Promise<void>
}

/** 团队创建表单的**唯一**状态与提交实现（弹窗版 / 独立页版共用）。
 *  employees 传入时：Lead 默认选中内置「系统协调者」（isBuiltin）；用户手动改过则不再覆盖。 */
export function useTeamCreate(rpc: EmployeeRpc, onCreated: () => void, employees: EmployeeDetail[] = []): TeamCreateState {
  const [teamName, setTeamName] = useState('')
  const [teamLead, setTeamLeadRaw] = useState('')
  const [teamQuota, setTeamQuota] = useState('') // S24 团队配额 JSON（空 = 不限制）
  const [teamWorkspace, setTeamWorkspace] = useState('') // 团队工作空间绝对路径（空 = 不限定）
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 用户是否手动选过 Lead（选过就不再自动填内置 Lead，包括选「不设 Lead」）。 */
  const leadTouchedRef = useRef(false)

  // 员工清单到位后默认选中内置「系统协调者」（后端 ensureBuiltinLead 必建，kind='lead'+isBuiltin）。
  useEffect(() => {
    if (leadTouchedRef.current) return
    const builtin = employees.find((e) => e.isBuiltin === true)
    if (builtin !== undefined) setTeamLeadRaw((cur) => (cur === '' ? builtin.id : cur))
  }, [employees])

  const setTeamLead = (v: string) => {
    leadTouchedRef.current = true
    setTeamLeadRaw(v)
  }

  const submit = async () => {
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
      await rpc.teamUpsert({
        name,
        leadEmployeeId: teamLead || null,
        quota,
        ...(teamWorkspace.trim() === '' ? {} : { workspacePath: teamWorkspace.trim() }),
      })
      onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return {
    teamName, setTeamName,
    teamLead, setTeamLead,
    teamQuota, setTeamQuota,
    teamWorkspace, setTeamWorkspace,
    busy,
    error,
    canSubmit: !busy && teamName.trim() !== '',
    submit,
  }
}

/** 团队创建表单的字段区（不含按钮）——弹窗版与独立页版共用同一份字段。 */
export function TeamCreateFields({ state, employees }: {
  state: TeamCreateState
  employees: EmployeeDetail[]
}) {
  return (
    <>
      <label className={styles.dialogLabel}>
        团队名称
        <input
          className={styles.dialogInput}
          value={state.teamName}
          placeholder="如：市场团队"
          onChange={(e) => state.setTeamName(e.target.value)}
        />
      </label>
      <label className={styles.dialogLabel}>
        Lead（协调者，可选；默认内置「系统协调者」）
        <select
          className={styles.dialogInput}
          value={state.teamLead}
          onChange={(e) => state.setTeamLead(e.target.value)}
        >
          <option value="">不设 Lead</option>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.isBuiltin === true ? `${e.name}（内置）` : e.name}
            </option>
          ))}
        </select>
      </label>
      <label className={styles.dialogLabel}>
        工作空间（绝对路径，可空 = 不限定）
        <input
          className={styles.dialogInput}
          value={state.teamWorkspace}
          placeholder={'如 D:\\work\\team-a 或 /home/me/team-a'}
          onChange={(e) => state.setTeamWorkspace(e.target.value)}
        />
      </label>
      <label className={styles.dialogLabel}>
        S24 配额（JSON，可空 = 不限制）
        <input
          className={styles.dialogInput}
          value={state.teamQuota}
          placeholder='{"maxMembers":5,"maxTasks":10,"maxMeetings":20}'
          onChange={(e) => state.setTeamQuota(e.target.value)}
        />
      </label>
    </>
  )
}

/**
 * 弹窗载体：字段 + 底部按钮行（取消 / 创建）。
 * 本组件返回 Fragment（不额外包 DOM 层），这样塞进 .dialog（flex column + gap）时
 * 与原来的 DOM 结构逐字一致，样式零回归；独立页那侧自行用容器包裹。
 */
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
  const state = useTeamCreate(rpc, onCreated, employees)

  return (
    <>
      <TeamCreateFields state={state} employees={employees} />
      {state.error !== null && <div className={styles.chatError}>{state.error}</div>}
      <div className={styles.dialogActions}>
        {onCancel !== undefined && (
          <button
            className={styles.chatRebuild}
            type="button"
            disabled={state.busy}
            onClick={onCancel}
          >
            取消
          </button>
        )}
        <button
          className={styles.chatSend}
          type="button"
          disabled={!state.canSubmit}
          onClick={() => void state.submit()}
        >
          创建
        </button>
      </div>
    </>
  )
}

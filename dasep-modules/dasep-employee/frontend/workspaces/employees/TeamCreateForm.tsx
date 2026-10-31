/**
 * 新建/编辑团队表单（S9：名称 + 成员 + Lead + S24 配额）—— 弹窗版与独立页版共用的唯一实现。
 *
 * 拆出来的原因：「创建团队」既保留员工 tab 的弹窗入口，又新增左侧任务 tab 的独立页入口；
 * 两处字段、校验（配额 JSON 解析）、提交动作完全一致，各写一份必然漂移，因此抽成共享表单。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额空 = 不限制。
 *
 * 2026-10-30 新增：
 *  - 「团队成员」多选（团队名称下面一项）：与新建员工 Skill 多选共用 dasep-component 的
 *    MultiSelectDropdown；提交时把选中清单作为 `members` 传给 teamUpsert
 *    （服务端全量替换成员行；不选 = 不动已有成员，编辑时取消全部=逐个 removeMember 兜底）。
 *  - 编辑模式（editTeam 传入）：预填名称 / Lead / 工作空间 / 配额 / 成员，提交走 teamUpsert(id)。
 *
 * 单实现双载体：状态与提交收敛成 `useTeamCreate` hook，字段收敛成 `TeamCreateFields`，
 * 因此**按钮位置由载体自己决定**——
 *   • 弹窗版（TeamCreateDialog）：按钮留在底部 .dialogActions（含「取消」，弹窗无 ×）；
 *   • 独立页版（TeamCreatePanel）：按钮放进头部标题行右侧（.headAction，与「新建数字员工」同款）。
 * 两处都调同一个 submit()，字段校验与配额解析不会因载体不同而漂移。
 */
import { useEffect, useRef, useState } from 'react'
import { MultiSelectDropdown, toast } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { AVATAR_CHOICES } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** 团队创建/编辑表单的状态 + 动作（两种载体共用；按钮位置由载体决定）。 */
export interface TeamCreateState {
  teamName: string
  setTeamName: (v: string) => void
  /** 团队成员（数字员工 id 清单；与新建员工 Skill 多选同一交互组件）。 */
  teamMembers: string[]
  setTeamMembers: (v: string[]) => void
  teamLead: string
  setTeamLead: (v: string) => void
  teamQuota: string
  setTeamQuota: (v: string) => void
  /** 团队工作空间（绝对路径，可空 = 不限定；2026-10-29 起成员任务会话以它为 cwd）。 */
  teamWorkspace: string
  setTeamWorkspace: (v: string) => void
  /** 团队头像 id（头像目录键；预填团队已有头像，新建默认 a37 群头像）。 */
  teamAvatar: string
  setTeamAvatar: (v: string) => void
  /** 编辑模式的目标团队（null = 新建）。 */
  editTeam: TeamDetail | null
  /** 提交中（按钮禁用 / 文案不变）。 */
  busy: boolean
  /** 提交报错（配额 JSON 解析失败 / 服务端校验失败）。 */
  error: string | null
  /** 是否可提交（名称非空且未在提交中）——载体拿它控制按钮 disabled。 */
  canSubmit: boolean
  submit: () => Promise<void>
}

/** 编辑目标里的现有员工成员 id（成员 diff 兜底用：全取消时服务端「空数组不动成员」兜不住）。 */
function editMemberIds(team: TeamDetail): string[] {
  return team.members
    .filter((m) => m.memberType === 'employee' && typeof m.employeeId === 'string' && m.employeeId !== '')
    .map((m) => m.employeeId!)
}

/** 团队创建/编辑表单的**唯一**状态与提交实现（弹窗版 / 独立页版共用）。
 *  employees 传入时：Lead 默认选中内置「系统协调者」（isBuiltin）；用户手动改过则不再覆盖。
 *  editTeam 传入 = 编辑模式（预填 + 提交带 id + 成员 diff 清理）。 */
export function useTeamCreate(
  rpc: EmployeeRpc,
  onCreated: () => void,
  employees: EmployeeDetail[] = [],
  editTeam: TeamDetail | null = null,
): TeamCreateState {
  const [teamName, setTeamName] = useState(editTeam?.name ?? '')
  const [teamMembers, setTeamMembers] = useState<string[]>(editTeam !== null ? editMemberIds(editTeam) : [])
  const [teamLead, setTeamLeadRaw] = useState(editTeam?.leadEmployeeId ?? '')
  const [teamQuota, setTeamQuota] = useState(
    editTeam?.quota !== undefined && Object.keys(editTeam.quota).length > 0 ? JSON.stringify(editTeam.quota) : '',
  ) // S24 团队配额 JSON（空 = 不限制）
  const [teamWorkspace, setTeamWorkspace] = useState(editTeam?.workspacePath ?? '') // 团队工作空间绝对路径（空 = 不限定）
  const [teamAvatar, setTeamAvatar] = useState(editTeam?.avatar ?? 'a37') // 团队头像目录键（编辑预填，新建默认 a37 群头像）
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 用户是否手动选过 Lead（选过就不再自动填内置 Lead，包括选「不设 Lead」）。 */
  const leadTouchedRef = useRef(editTeam !== null)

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
          const msg = err instanceof Error ? `配额 JSON 无效：${err.message}` : '配额 JSON 无效'
          setError(msg)
          // 顶部 5 秒失败 toast（与员工编辑页同款；inline 报错保留给表单就近定位）。
          toast(msg, { kind: 'error' })
          return
        }
      }
      const detail = await rpc.teamUpsert({
        ...(editTeam !== null ? { id: editTeam.id } : {}),
        name,
        leadEmployeeId: teamLead || null,
        quota,
        avatar: teamAvatar,
        ...(teamWorkspace.trim() === '' ? {} : { workspacePath: teamWorkspace.trim() }),
        // 成员全量替换（服务端口径：显式传且非空才替换）。选中了成员才传，空选不清已有成员。
        ...(teamMembers.length > 0
          ? { members: teamMembers.map((employeeId) => ({ memberType: 'employee' as const, employeeId })) }
          : {}),
      })
      // 编辑时把成员全部取消的兜底：服务端「空数组不动成员」覆盖不了「清空」，
      // 对着旧成员清单逐个 removeMember（新清单里已没有的才会被删）。
      if (editTeam !== null && teamMembers.length === 0) {
        for (const oldId of editMemberIds(editTeam)) {
          await rpc.teamRemoveMember(detail.id, 'employee', oldId).catch(() => {})
        }
      }
      // 顶部 5 秒成功 toast（参考员工编辑页「已保存」口径）；成功后的「留在当前页 / 关闭」
      // 由载体（独立页 / 弹窗）在 onCreated 里决定。
      toast(editTeam !== null ? '已保存' : `已创建「${name}」`, { kind: 'success' })
      onCreated()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast(`保存失败：${msg}`, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return {
    teamName, setTeamName,
    teamMembers, setTeamMembers,
    teamLead, setTeamLead,
    teamQuota, setTeamQuota,
    teamWorkspace, setTeamWorkspace,
    teamAvatar, setTeamAvatar,
    editTeam,
    busy,
    error,
    canSubmit: !busy && teamName.trim() !== '',
    submit,
  }
}

/** 团队创建/编辑表单的字段区（不含按钮）——弹窗版与独立页版共用同一份字段。 */
export function TeamCreateFields({ state, employees }: {
  state: TeamCreateState
  employees: EmployeeDetail[]
}) {
  return (
    <>
      {/* 团队头像：点选头像目录（与新建员工同源的 AVATAR_CHOICES）；列表、聊天窗口同步显示创建时保存的头像 */}
      <label className={styles.dialogLabel}>
        团队头像（点选更换；左侧列表与聊天窗口同步显示）
        <div className={styles.avatarGrid} role="radiogroup" aria-label="选择团队头像">
          {AVATAR_CHOICES.map((a) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={state.teamAvatar === a.id}
              title={a.id}
              className={state.teamAvatar === a.id ? `${styles.avatarCell} ${styles.avatarCellActive}` : styles.avatarCell}
              style={{ background: a.bg }}
              onClick={() => state.setTeamAvatar(a.id)}
            >
              {a.icon}
            </button>
          ))}
        </div>
      </label>
      <label className={styles.dialogLabel}>
        团队名称
        <input
          className={styles.dialogInput}
          value={state.teamName}
          placeholder="如：市场团队"
          onChange={(e) => state.setTeamName(e.target.value)}
        />
      </label>
      {/* 团队成员：下拉多选（与新建员工 Skill 多选共用 MultiSelectDropdown 组件） */}
      <div className={styles.dialogLabel}>
        团队成员（下拉多选；Lead 之外的数字员工执行人，可空后补）
        {employees.length === 0 ? (
          <div className={styles.chatHint}>暂无可选员工——先创建数字员工，再回来加成员。</div>
        ) : (
          <MultiSelectDropdown
            options={employees.map((e) => ({
              value: e.id,
              // 下拉面板显示完整信息（名字 · 角色 + persona 描述 + 内置标记）
              label: e.role !== null && e.role !== '' ? `${e.name} · ${e.role}` : e.name,
              description: e.persona ?? undefined,
              hint: e.isBuiltin === true ? '内置' : undefined,
              // 选中后的 chip 只显示名字（不显示角色/描述/内置标记）
              chipLabel: e.name,
            }))}
            value={state.teamMembers}
            onChange={state.setTeamMembers}
            placeholder="点选团队成员…"
            searchPlaceholder="搜索员工名或岗位…"
          />
        )}
      </div>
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
export default function TeamCreateForm({ employees, rpc, editTeam, onCancel, onCreated }: {
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
  /** 编辑模式的目标团队（null / 不传 = 新建）。 */
  editTeam?: TeamDetail | null
  /**
   * 「取消」按钮的动作；**不传则不渲染该按钮**——独立页（TeamCreatePanel）右上角
   * 已有 × 关闭，再放一个「取消」是重复入口，因此那侧不传。
   * 弹窗版（TeamCreateDialog）无 ×，必须传，否则遮罩层无法关闭。
   */
  onCancel?: () => void
  /** 创建成功回调（父级负责 reload / 关弹窗 / 收页面）。 */
  onCreated: () => void
}) {
  const state = useTeamCreate(rpc, onCreated, employees, editTeam ?? null)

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
          {editTeam != null ? '保存' : '创建'}
        </button>
      </div>
    </>
  )
}

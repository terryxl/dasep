/**
 * 新建/编辑团队表单（S9：名称 + 成员 + Lead + S24 配额）—— 弹窗版与独立页版共用的唯一实现。
 *
 * 拆出来的原因：「创建团队」既保留员工 tab 的弹窗入口，又新增左侧任务 tab 的独立页入口；
 * 两处字段、校验（配额三格数字）、提交动作完全一致，各写一份必然漂移，因此抽成共享表单。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额全空 = 不限制（提交 `{}`，能把旧配额清掉）。
 *
 * 2026-11-01：S24 配额从「一整段 JSON 文本框」拆成三格数字输入（成员总数 / 未完成任务 / 会议总数），
 * 不再要求用户背 maxMembers/maxTasks/maxMeetings 这些 key。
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
import type { EmployeeDetail, TeamDetail, TeamQuota } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { GROUP_AVATAR_CHOICES } from './market/employeeAvatars'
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
  /** S24 配额（拆三格数字输入，空 = 不限制）：成员总数 / 未完成任务 / 会议总数。 */
  quotaMembers: string
  setQuotaMembers: (v: string) => void
  quotaTasks: string
  setQuotaTasks: (v: string) => void
  quotaMeetings: string
  setQuotaMeetings: (v: string) => void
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

/**
 * 配额存储值 → 输入框文案（只有非负整数才回填；非法/缺省 → 空串 = 不限制）。
 * 表单只暴露 maxMembers / maxTasks / maxMeetings 三项，其余键（如历史遗留 maxEmployees）不展示。
 */
function quotaText(v: unknown): string {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? String(v) : ''
}

/** 输入框文案 → 配额整数：空 = 不限制（undefined）；非法（负数/小数/非数字）→ null 交给调用方报错。 */
function quotaNumber(raw: string): number | undefined | null {
  const s = raw.trim()
  if (s === '') return undefined
  const n = Number(s)
  if (!Number.isInteger(n) || n < 0) return null
  return n
}

/** 团队创建/编辑表单的**唯一**状态与提交实现（弹窗版 / 独立页版共用）。
 *  employees 传入时：Lead 默认选中内置「管家」（isBuiltin）；用户手动改过则不再覆盖。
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
  // S24 团队配额：拆三格数字输入（空 = 不限制）——原先是整段 JSON 文本框，用户得背 key 名
  const [quotaMembers, setQuotaMembers] = useState(quotaText(editTeam?.quota?.maxMembers))
  const [quotaTasks, setQuotaTasks] = useState(quotaText(editTeam?.quota?.maxTasks))
  const [quotaMeetings, setQuotaMeetings] = useState(quotaText(editTeam?.quota?.maxMeetings))
  /** 表单不暴露、但编辑时必须原样带回去的存量键（maxEmployees = 员工成员上限，历史配置里有）。 */
  const keptQuotaRef = useRef<Record<string, number>>(
    typeof editTeam?.quota?.maxEmployees === 'number'
      ? { maxEmployees: editTeam.quota.maxEmployees as number }
      : {},
  )
  const [teamWorkspace, setTeamWorkspace] = useState(editTeam?.workspacePath ?? '') // 团队工作空间绝对路径（空 = 不限定）
  const [teamAvatar, setTeamAvatar] = useState(editTeam?.avatar ?? 'a37') // 团队头像目录键（编辑预填，新建默认 a37 群头像）
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 用户是否手动选过 Lead（选过就不再自动填内置 Lead，包括选「不设 Lead」）。 */
  const leadTouchedRef = useRef(editTeam !== null)

  // 员工清单到位后默认选中内置「系统管家」（后端 ensureBuiltinLead 必建，kind='lead'+isBuiltin）。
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
    // 群名称可空（2026-11-02）：不填也允许创建，落库空串，展示层用成员昵称拼名。
    const name = teamName.trim()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // S24 配额：三格数字（空 = 不限制）。非法输入（负数/小数/非数字）→ 明确报错，不再让用户手写 JSON。
      const quota: Record<string, number> = { ...keptQuotaRef.current }
      const slots: [keyof TeamQuota, string, string][] = [
        ['maxMembers', '成员总数上限', quotaMembers],
        ['maxTasks', '未完成任务上限', quotaTasks],
        ['maxMeetings', '会议总数上限', quotaMeetings],
      ]
      for (const [key, label, raw] of slots) {
        const n = quotaNumber(raw)
        if (n === null) {
          const msg = `「${label}」需填 0 或正整数（留空 = 不限制）`
          setError(msg)
          // 顶部 5 秒失败 toast（与员工编辑页同款；inline 报错保留给表单就近定位）。
          toast(msg, { kind: 'error' })
          return
        }
        if (n !== undefined) quota[key] = n
      }
      const detail = await rpc.teamUpsert({
        ...(editTeam !== null ? { id: editTeam.id } : {}),
        name,
        leadEmployeeId: teamLead || null,
        // 一律显式传对象：全空 = `{}`，服务端按「覆盖」落库即为不限制（传 undefined 会保留旧配额，清不掉）。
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
      toast(editTeam !== null ? '已保存' : name !== '' ? `已创建「${name}」` : '已创建', { kind: 'success' })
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
    quotaMembers, setQuotaMembers,
    quotaTasks, setQuotaTasks,
    quotaMeetings, setQuotaMeetings,
    teamWorkspace, setTeamWorkspace,
    teamAvatar, setTeamAvatar,
    editTeam,
    busy,
    error,
    canSubmit: !busy,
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
      {/* 团队头像：只列「多人」头像（2/3/4 人三档、各 8 个、每档一套配色）——
          员工那套单人/机器人头像不在这里出现（用户口径：多人头像只给创建群用，其余只给创建员工用） */}
      <div className={styles.pubField}>
        <span className={styles.pubLabel}>团队头像（2 人 / 3 人 / 4 人三档，每档一套配色；左侧列表与聊天窗口同步显示）</span>
        <div className={styles.avatarGrid} role="radiogroup" aria-label="选择团队头像">
          {GROUP_AVATAR_CHOICES.map((a) => (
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
      </div>
      <label className={styles.pubField}>
        <span className={styles.pubLabel}>群名称</span>
        <input
          className={styles.pubInput}
          value={state.teamName}
          placeholder="如：数字化运营（不填则左侧显示成员昵称）"
          onChange={(e) => state.setTeamName(e.target.value)}
        />
      </label>
      {/* 团队成员：下拉多选（与新建员工 Skill 多选共用 MultiSelectDropdown 组件） */}
      <div className={styles.pubField}>
        <span className={styles.pubLabel}>成员（下拉多选；Lead 之外的数字员工执行人，可空后补）</span>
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
      <label className={styles.pubField}>
        <span className={styles.pubLabel}>Lead（协调者，可选；默认内置「系统协调者」）</span>
        <select
          className={styles.pubSelect}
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
      <label className={styles.pubField}>
        <span className={styles.pubLabel}>工作空间（绝对路径，可空 = 不限定）</span>
        <input
          className={styles.pubInput}
          value={state.teamWorkspace}
          placeholder={'如 D:\\work\\team-a 或 /home/me/team-a'}
          onChange={(e) => state.setTeamWorkspace(e.target.value)}
        />
      </label>
      {/* S24 配额：拆成三格数字输入（留空 = 不限制）——原先是整段 JSON 文本框，得自己背 key 名。
          口径与后端 quotaViolations 一致：成员总数含员工+真人；任务只算未完成；会议算历史累计。 */}
      <div className={styles.pubField}>
        <span className={styles.pubLabel}>S24 配额（留空 = 不限制）</span>
        <div className={styles.quotaRow}>
          <label className={styles.quotaCell}>
            成员总数上限
            <input
              className={styles.pubInput}
              inputMode="numeric"
              value={state.quotaMembers}
              placeholder="不限"
              onChange={(e) => state.setQuotaMembers(e.target.value)}
            />
          </label>
          <label className={styles.quotaCell}>
            未完成任务上限
            <input
              className={styles.pubInput}
              inputMode="numeric"
              value={state.quotaTasks}
              placeholder="不限"
              onChange={(e) => state.setQuotaTasks(e.target.value)}
            />
          </label>
          <label className={styles.quotaCell}>
            会议总数上限
            <input
              className={styles.pubInput}
              inputMode="numeric"
              value={state.quotaMeetings}
              placeholder="不限"
              onChange={(e) => state.setQuotaMeetings(e.target.value)}
            />
          </label>
        </div>
        <span className={styles.quotaHint}>成员含员工与真人；任务只算未完成（完成后释放额度）；会议算历史累计。</span>
      </div>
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

/**
 * 新建/编辑团队表单（名称 + 成员 + 管家 + 配额 + 工作空间）—— 弹窗版与独立页版共用的唯一实现。
 *
 * 拆出来的原因：「创建团队」既保留员工 tab 的弹窗入口，又新增左侧任务 tab 的独立页入口；
 * 两处字段、校验（配额三格数字）、提交动作完全一致，各写一份必然漂移，因此抽成共享表单。
 * 名字永久不复用由 DAO 校验（撞占用会报错）；配额全空 = 不限制（提交 `{}`，能把旧配额清掉）。
 *
 * 2026-11-03 调整（创建群聊需求）：
 *  - 工作空间改为「点击弹出本地目录选择框」（桌面壳走 getWorkspaceHost().pickFolderNative()，
 *    浏览器环境给提示回退），不再手填路径。
 *  - 「管家」（原 Lead）下拉移除内置管家；内置管家**始终**作为成员进群（无论是否设管家，都不可移除）。
 *  - 创建群时若未显式指定管家 ⇒ **默认由内置管家担任 Lead**（leadEmployeeId = 内置管家 id），
 *    避免「团队未设置 Lead」的系统提示；编辑时同样兜底。
 *  - 群成员下拉移除内置管家，且必填（设了管家就必须选真实员工成员；内置管家只作系统协调者，不算工作成员）。
 *  - 配额标题去掉「S24」前缀（就叫「配额」）；其余三格（成员总数/未完成任务/会议总数）不变。
 *  - 字段顺序：成员置顶（必填、始终可见），其余（头像/群名/工作空间/管家/配额）收进
 *    可折叠「更多配置」长条，默认折叠隐藏。
 *  - 头像不选时提交随机取一个（不再默认固定 a37）。
 *  - 创建成功后 onCreated 带上新建/编辑后的 TeamDetail，供父级直接跳到该群聊窗口。
 *
 * 2026-11-01：S24 配额从「一整段 JSON 文本框」拆成三格数字输入（成员总数 / 未完成任务 / 会议总数），
 * 不再要求用户背 maxMembers/maxTasks/maxMeetings 这些 key。
 *
 * 2026-10-30 新增：
 *  - 「团队成员」多选（团队名称下面一项）：与新建员工 Skill 多选共用 dasep-component 的
 *    MultiSelectDropdown；提交时把选中清单作为 `members` 传给 teamUpsert。
 *  - 编辑模式（editTeam 传入）：预填名称 / 管家 / 工作空间 / 配额 / 成员，提交走 teamUpsert(id)。
 *
 * 单实现双载体：状态与提交收敛成 `useTeamCreate` hook，字段收敛成 `TeamCreateFields`，
 * 因此**按钮位置由载体自己决定**——
 *   • 弹窗版（TeamCreateDialog）：按钮留在底部 .dialogActions（含「取消」，弹窗无 ×）；
 *   • 独立页版（TeamCreatePanel）：按钮放进头部标题行右侧（.headAction，与「新建数字员工」同款）。
 * 两处都调同一个 submit()，字段校验与配额解析不会因载体不同而漂移。
 */
import { useRef, useState } from 'react'
import { MultiSelectDropdown, getWorkspaceHost, toast } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail, TeamQuota } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { GROUP_AVATAR_CHOICES } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** 团队创建/编辑表单的状态 + 动作（两种载体共用；按钮位置由载体决定）。 */
export interface TeamCreateState {
  teamName: string
  setTeamName: (v: string) => void
  /** 团队成员（数字员工 id 清单；与新建员工 Skill 多选同一交互组件；不含内置管家）。 */
  teamMembers: string[]
  setTeamMembers: (v: string[]) => void
  teamLead: string
  setTeamLead: (v: string) => void
  /** 配额（拆三格数字输入，空 = 不限制）：成员总数 / 未完成任务 / 会议总数。 */
  quotaMembers: string
  setQuotaMembers: (v: string) => void
  quotaTasks: string
  setQuotaTasks: (v: string) => void
  quotaMeetings: string
  setQuotaMeetings: (v: string) => void
  /** 团队工作空间（绝对路径，可空 = 不限定；点击输入框弹出本地目录选择框，2026-11-03）。 */
  teamWorkspace: string
  setTeamWorkspace: (v: string) => void
  /** 团队头像 id（头像目录键；空串 = 未选 ⇒ 提交时随机取一个，2026-11-03）。 */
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

/** 取随机群头像 id（头像未选时兜底）。 */
function randomGroupAvatar(): string {
  return GROUP_AVATAR_CHOICES[Math.floor(Math.random() * GROUP_AVATAR_CHOICES.length)]!.id
}

/** 团队创建/编辑表单的**唯一**状态与提交实现（弹窗版 / 独立页版共用）。
 *  编辑目标 editTeam 传入 = 编辑模式（预填 + 提交带 id + 成员 diff 清理）。 */
export function useTeamCreate(
  rpc: EmployeeRpc,
  onCreated: (team: TeamDetail) => void,
  employees: EmployeeDetail[] = [],
  editTeam: TeamDetail | null = null,
): TeamCreateState {
  const [teamName, setTeamName] = useState(editTeam?.name ?? '')
  const builtinId = employees.find((e) => e.isBuiltin === true)?.id
  // 成员：编辑预填时去掉内置管家（下拉里不出现，避免幽灵选中项）；新建为空。
  const [teamMembers, setTeamMembers] = useState<string[]>(
    editTeam !== null ? editMemberIds(editTeam).filter((id) => id !== builtinId) : [],
  )
  // 管家（原 Lead）：只列真实员工；默认空 = 不设管家 ⇒ 提交时内置管家自动进群（见 submit）。
  const [teamLead, setTeamLead] = useState(editTeam?.leadEmployeeId ?? '')
  // 配额：拆三格数字输入（空 = 不限制）——原先是整段 JSON 文本框，用户得背 key 名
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
  // 头像：空串 = 未选 ⇒ 提交时随机取一个（不再默认固定 a37）。
  const [teamAvatar, setTeamAvatar] = useState(editTeam?.avatar ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    // 群名称可空（2026-11-02）：不填也允许创建，落库空串，展示层用成员昵称拼名。
    const name = teamName.trim()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // 配额：三格数字（空 = 不限制）。非法输入（负数/小数/非数字）→ 明确报错，不再让用户手写 JSON。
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
          toast(msg, { kind: 'error' })
          return
        }
        if (n !== undefined) quota[key] = n
      }
      // 成员：下拉里已排掉内置管家（避免幽灵选中项）；内置管家**始终**作为成员进群，
      // 不设管家时它即协调者，设了管家时它仍留在群内——不可移除（2026-11-03 用户口径）。
      const finalMembers = [...teamMembers]
      const builtin = employees.find((e) => e.isBuiltin === true)
      if (builtin !== undefined && !finalMembers.includes(builtin.id)) finalMembers.push(builtin.id)
      // 群成员必填：设了管家就必须选真实员工成员（内置管家只是系统协调者，不算工作成员）。
      if (teamLead !== '' && teamMembers.length === 0) {
        const msg = '群成员必填：请至少选择一名数字员工'
        setError(msg)
        toast(msg, { kind: 'error' })
        return
      }
      // 头像未选 ⇒ 随机取一个群头像（2026-11-03）。
      const finalAvatar = teamAvatar === '' ? randomGroupAvatar() : teamAvatar
      // 管家（Lead）：未显式指定 ⇒ 默认由内置管家担任（2026-11-03 用户口径：创建群默认把管家设为 Lead）。
      // 内置管家必然在群内，点派单由它判定，避免「团队未设置 Lead」的系统提示。
      const finalLead = teamLead !== '' ? teamLead : (builtin !== undefined ? builtin.id : null)
      const detail = await rpc.teamUpsert({
        ...(editTeam !== null ? { id: editTeam.id } : {}),
        name,
        leadEmployeeId: finalLead,
        // 一律显式传对象：全空 = `{}`，服务端按「覆盖」落库即为不限制（传 undefined 会保留旧配额，清不掉）。
        quota,
        avatar: finalAvatar,
        ...(teamWorkspace.trim() === '' ? {} : { workspacePath: teamWorkspace.trim() }),
        // 成员全量替换（服务端口径：显式传且非空才替换）。
        members: finalMembers.map((employeeId) => ({ memberType: 'employee' as const, employeeId })),
      })
      // 顶部 5 秒成功 toast（参考员工编辑页「已保存」口径）；成功后的「留在当前页 / 跳转」
      // 由载体（独立页 / 弹窗）在 onCreated 里按 team 决定。
      toast(editTeam !== null ? '已保存' : name !== '' ? `已创建「${name}」` : '已创建', { kind: 'success' })
      onCreated(detail)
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

/** 工作空间：点击弹出系统目录选择框（桌面壳走 pickFolderNative；浏览器给提示）。 */
async function pickTeamWorkspace(setTeamWorkspace: (v: string) => void): Promise<void> {
  try {
    const picked = await getWorkspaceHost().pickFolderNative()
    if (picked === undefined) {
      // 浏览器开发环境 / 壳未注册 dialog 插件：没有系统选择框，别静默什么都不做。
      toast('当前环境打不开系统文件夹选择框（请在桌面端设置）', { kind: 'error' })
      return
    }
    if (picked === null || picked.trim() === '') return // 用户取消
    setTeamWorkspace(picked.trim())
  } catch (e) {
    toast(`选择目录失败：${e instanceof Error ? e.message : String(e)}`, { kind: 'error' })
  }
}

/** 团队创建/编辑表单的字段区（不含按钮）——弹窗版与独立页版共用同一份字段。 */
export function TeamCreateFields({ state, employees }: {
  state: TeamCreateState
  employees: EmployeeDetail[]
}) {
  // 「更多配置」折叠（默认收起，把其余字段藏起来，成员置顶始终可见）。
  const [moreOpen, setMoreOpen] = useState(false)
  // 下拉候选：内置管家不出现在成员/管家两个下拉里（避免幽灵选中；管家空置时由它自动进群兜底）。
  const realEmployees = employees.filter((e) => e.isBuiltin !== true)

  return (
    <>
      {/* ① 群成员：置顶、必填、始终可见 */}
      <div className={styles.pubField}>
        <span className={styles.pubLabel}>
          群成员（必填；下拉多选，不含内置管家；系统管家始终在群内、不可移除）
        </span>
        {realEmployees.length === 0 ? (
          <div className={styles.chatHint}>暂无可选员工——先创建数字员工，再回来加成员。</div>
        ) : (
          <MultiSelectDropdown
            options={realEmployees.map((e) => ({
              value: e.id,
              label: e.role !== null && e.role !== '' ? `${e.name} · ${e.role}` : e.name,
              description: e.persona ?? undefined,
              chipLabel: e.name,
            }))}
            value={state.teamMembers}
            onChange={state.setTeamMembers}
            placeholder="点选群成员…"
            searchPlaceholder="搜索员工名或岗位…"
          />
        )}
      </div>

      {/* ② 更多配置：可折叠长条（默认收起） */}
      <button
        type="button"
        className={styles.moreConfigBar}
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((o) => !o)}
      >
        <span>更多配置</span>
        <span className={moreOpen ? `${styles.moreConfigChevron} ${styles.moreConfigChevronOpen}` : styles.moreConfigChevron}>▾</span>
      </button>

      {moreOpen && (
        <div className={styles.moreConfigBody}>
          {/* 团队头像：只列「多人」头像（2/3/4 人三档、各 8 个、每档一套配色）——
              员工那套单人/机器人头像不在这里出现 */}
          <div className={styles.pubField}>
            <span className={styles.pubLabel}>团队头像（2 人 / 3 人 / 4 人三档，每档一套配色；不选则随机取一个）</span>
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
          {/* 工作空间：点击弹出本地目录选择框（桌面壳） */}
          <div className={styles.pubField}>
            <span className={styles.pubLabel}>工作空间（点击选择本地目录；可空 = 不限定）</span>
            <div
              className={styles.dirPicker}
              role="button"
              tabIndex={0}
              onClick={() => void pickTeamWorkspace(state.setTeamWorkspace)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  void pickTeamWorkspace(state.setTeamWorkspace)
                }
              }}
            >
              <span className={state.teamWorkspace ? styles.dirPath : styles.dirPathEmpty}>
                {state.teamWorkspace || '点击选择本地目录…'}
              </span>
              <span className={styles.dirPickerHint}>浏览…</span>
            </div>
          </div>
          {/* 管家（原 Lead）：下拉排除内置管家；空 = 不设，内置管家自动进群 */}
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>管家（团队协调者，Lead；不选则默认由内置管家担任，它始终在群内）</span>
            <select
              className={styles.pubSelect}
              value={state.teamLead}
              onChange={(e) => state.setTeamLead(e.target.value)}
            >
              <option value="">默认（内置管家担任 Lead 并进群）</option>
              {realEmployees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
          {/* 配额：拆成三格数字输入（留空 = 不限制） */}
          <div className={styles.pubField}>
            <span className={styles.pubLabel}>配额（留空 = 不限制）</span>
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
        </div>
      )}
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
  /** 创建/编辑成功回调（带回落库的 TeamDetail，父级负责跳转 / 关弹窗 / 收页面）。 */
  onCreated: (team: TeamDetail) => void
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

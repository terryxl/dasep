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
 *  - 配额标题去掉「S24」前缀（就叫「配额」）；其余三格（成员总数/未完成任务/会议总数）不变。
 *  - 字段顺序：成员置顶（始终可见），其余（头像/群名/工作空间/管家/配额）收进
 *    可折叠「更多配置」长条，默认折叠隐藏。
 *  - 头像不选时提交随机取一个（不再默认固定 a37）。
 *  - 创建成功后 onCreated 带上新建/编辑后的 TeamDetail，供父级直接跳到该群聊窗口。
 *
 * 2026-11-12 调整（管家改为可选进群，用户口径）：
 *  - 群成员下拉**包含内置管家且排第一**，但新建时默认不勾选；用户可自行勾它进群。
 *  - 「团队协调者（Lead）」与群成员**分离成独立项**，默认选中系统内置「管家」，也可指定任意数字员工。
 *  - 管家进群只有两个显式来源：① 被选为团队协调者（默认即此）；② 在群成员里被勾选。
 *    两者都不满足 ⇒ 管家不在群里（不再是「始终在群内、不可移除」）。
 *  - 被指定为协调者的员工自动进群（Lead 不在群里无法派单）。
 *  - 群成员不再强制至少一名真实员工：默认「协调者=管家、群成员留空」也能直接建群。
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
import { useEffect, useRef, useState } from 'react'
import { MultiSelectDropdown, getWorkspaceHost, toast } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail, TeamQuota, TeamPromptPolicyIssue } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { GROUP_AVATAR_CHOICES } from './market/employeeAvatars'
import { TeamBuilderPromptSamples } from './TeamBuilderPromptSamples'
import styles from './employees.module.scss'

/** 团队创建/编辑表单的状态 + 动作（两种载体共用；按钮位置由载体决定）。 */
export interface TeamCreateState {
  teamName: string
  setTeamName: (v: string) => void
  /** 群成员（数字员工 id 清单，可含内置管家；新建默认不勾管家，编辑按库里原值预填）。 */
  teamMembers: string[]
  setTeamMembers: (v: string[]) => void
  /** 团队协调者（Lead）员工 id；新建默认 = 系统内置管家 id，'' = 不指定。 */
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
  /**
   * 本群设定（群级提示词，2026-11-25）：这个群里**所有员工共用**的事实与边界
   * （服务对象 / 数据口径 / 权限与发布 / 交付去处）。空串 = 不注入。
   * 岗位方法论（怎么排菜单、怎么算用量）属于员工自己的 Persona，不要写在这里。
   */
  teamPrompt: string
  setTeamPrompt: (v: string) => void
  /**
   * 群设定与实际权限的漂移告警（2026-11-25，P4-a）：空数组 = 一致。
   * 只提示不阻断——设定是人写的中文，硬拦会逼着人改写措辞。
   */
  promptIssues: TeamPromptPolicyIssue[]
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
  const builtinId = employees.find((e) => e.isBuiltin === true)?.id ?? ''
  // 群成员：编辑按库里原值预填（管家在群里就保留选中态，用户可取消 ⇒ 移出群）；新建为空 ⇒ 默认不勾管家。
  const [teamMembers, setTeamMembers] = useState<string[]>(
    editTeam !== null ? editMemberIds(editTeam) : [],
  )
  // 团队协调者：新建默认选中系统内置管家，可改选其他员工或清空；编辑按库里原值（null → 不指定）。
  const [teamLead, setTeamLead] = useState(
    editTeam !== null ? (editTeam.leadEmployeeId ?? '') : builtinId,
  )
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
  // 本群设定（2026-11-25）：编辑时预填库里的值；提交一律显式传（空串 = 清除）。
  const [teamPrompt, setTeamPrompt] = useState(editTeam?.teamPrompt ?? '')
  const [promptIssues, setPromptIssues] = useState<TeamPromptPolicyIssue[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /**
   * 2026-11-25（P4-a）：拉一次群设定 ↔ 实际权限的漂移审计。
   * 编辑模式打开表单就拉（老板能当场看见「说的和给的不一致」），保存后再拉一次（成员/设定刚变过）。
   * 失败静默降级为「无告警」——审计不是保存流程的一部分，不能因为它挡住保存。
   */
  const refreshPromptAudit = async (teamId: string): Promise<void> => {
    if (teamId === '') { setPromptIssues([]); return }
    try {
      const r = await rpc.teamPromptAudit(teamId)
      setPromptIssues(r.issues)
    } catch {
      setPromptIssues([])
    }
  }

  useEffect(() => {
    if (editTeam !== null) void refreshPromptAudit(editTeam.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editTeam?.id])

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
      // 团队协调者（Lead）：'' = 不指定；否则就是选中的员工 id（新建默认 = 内置管家）。
      const finalLead = teamLead !== '' ? teamLead : null
      // 成员：群成员下拉里管家可选但默认不勾（2026-11-12）。管家进群只有两个显式来源——
      //   ① 被选为团队协调者（默认即此）；② 在群成员里被勾选。两者都不满足 ⇒ 管家不进群。
      // 协调者无论是谁都必须进群，否则派单 / 点派单找不到 Lead。
      const builtin = employees.find((e) => e.isBuiltin === true)
      const finalMembers = [...teamMembers]
      const addMember = (id: string | undefined): void => {
        if (id !== undefined && id !== '' && !finalMembers.includes(id)) finalMembers.push(id)
      }
      if (builtin !== undefined && (finalLead === builtin.id || teamMembers.includes(builtin.id))) {
        addMember(builtin.id)
      }
      if (finalLead !== null) addMember(finalLead)
      // 一个成员都没有的群没有意义；且服务端「members 空数组 = 不清已有成员」，编辑时静默失败更糟。
      if (finalMembers.length === 0) {
        const msg = '请至少选择一名群成员，或指定团队协调者'
        setError(msg)
        toast(msg, { kind: 'error' })
        return
      }
      // 头像未选 ⇒ 随机取一个群头像（2026-11-03）。
      const finalAvatar = teamAvatar === '' ? randomGroupAvatar() : teamAvatar
      const detail = await rpc.teamUpsert({
        ...(editTeam !== null ? { id: editTeam.id } : {}),
        name,
        leadEmployeeId: finalLead,
        // 一律显式传对象：全空 = `{}`，服务端按「覆盖」落库即为不限制（传 undefined 会保留旧配额，清不掉）。
        quota,
        avatar: finalAvatar,
        // 本群设定（2026-11-25）：一律显式传 —— 传 undefined 会保留旧值，用户就再也清不掉了。
        // 不做 slice：长度上限由服务端报错（静默截断会让人以为存进去了，实际只按半段规矩干活）。
        teamPrompt: teamPrompt.trim(),
        ...(teamWorkspace.trim() === '' ? {} : { workspacePath: teamWorkspace.trim() }),
        // 成员全量替换（服务端口径：显式传且非空才替换）。
        members: finalMembers.map((employeeId) => ({ memberType: 'employee' as const, employeeId })),
      })
      // 顶部 5 秒成功 toast（参考员工编辑页「已保存」口径）；成功后的「留在当前页 / 跳转」
      // 由载体（独立页 / 弹窗）在 onCreated 里按 team 决定。
      toast(editTeam !== null ? '已保存' : name !== '' ? `已创建「${name}」` : '已创建', { kind: 'success' })
      void refreshPromptAudit(detail.id)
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
    teamPrompt, setTeamPrompt,
    promptIssues,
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
  // 下拉候选（2026-11-12）：内置管家排第一，其余按库里原序。群成员默认不勾管家，
  // 团队协调者默认选中管家；两处共用同一份候选，避免成员/协调者名单漂移。
  // 2026-11-14：已停用的员工不进成员/协调者候选（用户要求：创建群时成员列表不显示已禁用员工）；
  // 内置管家不参与此过滤（它是群协调者默认人选，且内置员工不存在「停用」语义）。
  const builtin = employees.find((e) => e.isBuiltin === true)
  const realEmployees = employees.filter((e) => e.isBuiltin !== true && e.status !== 'disabled')
  const memberCandidates = builtin !== undefined ? [builtin, ...realEmployees] : realEmployees

  return (
    <>
      {/* ① 群成员：置顶、始终可见；管家排第一但默认不勾（2026-11-12） */}
      <div className={styles.pubField}>
        <span className={styles.pubLabel}>
          群成员（下拉多选；「管家」默认不勾选，可自行选择进群；团队协调者默认是管家）
        </span>
        {memberCandidates.length === 0 ? (
          <div className={styles.chatHint}>暂无可选员工——先创建数字员工，再回来加成员。</div>
        ) : (
          <MultiSelectDropdown
            options={memberCandidates.map((e) => ({
              value: e.id,
              // 管家的 role 是一整段职责描述，拼进 label 会把下拉撑爆 ⇒ 只显示名字。
              label: e.isBuiltin ? e.name : (e.role !== null && e.role !== '' ? `${e.name} · ${e.role}` : e.name),
              description: e.isBuiltin ? '系统内置 · 可担任团队协调者' : (e.persona ?? undefined),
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
          {/* 本群设定（2026-11-25）：群级提示词 —— 这个群里所有员工共用的事实与边界。
              与员工 Persona 的分工写在 hint 里，避免用户把「怎么排菜单」这类方法论抄到群里（每轮每人都带一份）。 */}
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>本群设定（群级提示词；只写这个群的事实与边界，所有员工共读）</span>
            <textarea
              className={styles.pubTextarea}
              value={state.teamPrompt}
              maxLength={2000}
              placeholder={
                '对象：二店 · 堂食+外卖（本群只谈二店）\n' +
                '数据：只用二店近 4 周销量与本店供货商报价\n' +
                '权限：改价 / 上活动 / 回评待店长确认；成本与毛利不外显\n' +
                '交付：成品发本群文字，需人动手的列成待办'
              }
              onChange={(e) => state.setTeamPrompt(e.target.value)}
            />
            <span className={styles.quotaHint}>
              只写四类：服务对象 / 数据口径 / 权限与发布 / 交付去处。岗位怎么做写在员工自己的 Persona 里（写在这里每名员工都会重复带一遍）。
              {state.teamPrompt.length > 0 ? ` 已填 ${state.teamPrompt.length}/2000 字。` : ' 留空 = 不注入。'}
            </span>
            {/* P4-a（2026-11-25）：设定里写了「只读/不许发布」，但实际权限给得更宽 —— 提示不阻断。 */}
            {state.promptIssues.length > 0 && (
              <div
                data-testid="team-prompt-issues"
                style={{
                  marginTop: 6, padding: '8px 10px', borderRadius: 8,
                  border: '1px solid rgba(240,160,40,.45)', background: 'rgba(240,160,40,.08)',
                  fontSize: 12, lineHeight: 1.55,
                }}
              >
                <div style={{ fontWeight: 500, marginBottom: 4 }}>设定与当前权限不一致（仅提示，不影响保存）</div>
                {state.promptIssues.map((i) => (
                  <div key={i.code} style={{ marginTop: 2 }}>· {i.message}</div>
                ))}
                <div style={{ opacity: .65, marginTop: 4 }}>
                  要么改设定，要么把对应员工的能力/权限档收窄——否则这条边界只有人守得住。
                </div>
              </div>
            )}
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
          {/* 团队协调者（Lead，2026-11-12）：与群成员分离，默认选中系统内置「管家」。
              选中谁谁进群；管家只有「被选为协调者」或「群成员里被勾」时才进群，可被移出。 */}
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>团队协调者（Lead；默认选中「管家」，也可指定其他数字员工；协调者自动进群）</span>
            <select
              className={styles.pubSelect}
              value={state.teamLead}
              onChange={(e) => state.setTeamLead(e.target.value)}
            >
              <option value="">不指定协调者</option>
              {memberCandidates.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}{e.isBuiltin ? '（系统内置）' : ''}
                </option>
              ))}
            </select>
            {/* 2026-11-26 口径说明：内置管家对协作工具的豁免（keepLeadToolsFor）。
                不写清会让人以为「能力白名单」对管家也生效，然后怀疑管家为什么不派单。 */}
            <span className={styles.pubFieldHint}>
              内置「管家」始终可以看任务板、派任务、批低危写文件，不受它的「能力白名单」勾选影响（否则它接不住活）；改选其他员工作协调者时，工具仍按那名员工自己的能力白名单。
            </span>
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

      {/* ③ 页面最底部：六个行业的「和管家对话建团队」示例，默认折叠、点标题展开。
          只在新建模式显示；编辑已有群聊时不需要再引导去和管家对话。
          独立页与弹窗版共用本字段区，所以两个新建入口都能看到（各自外层容器可滚动）。 */}
      {state.editTeam === null && <TeamBuilderPromptSamples />}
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

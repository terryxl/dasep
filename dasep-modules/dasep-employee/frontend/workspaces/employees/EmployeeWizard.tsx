/**
 * S23 团队构建器：员工创建/编辑表单（固定大窗，单页全量：基本信息 · Skill · 能力 · 模型与运行参数）
 * —— 从 Employees.tsx 拆出的独立组件。
 *
 * 新建（editEmp=null）或编辑（预填 EmployeeDetail，含状态；「设置」入口复用）；
 * Skill / 能力白名单多选下拉用 dasep-component 共享组件 MultiSelectDropdown；
 * 保存（upsert 服务端二次校验：skill 引用硬拒 / 名字复用 / model 格式）成功后回调
 * onSaved(emp, tryChat)，由父级 reload 并按需立即打开该员工单聊（试聊）。
 *
 * 版式约定：所有字段的解释/描述文字一律放在**标题后括号内**（与 Skill / 能力白名单 /
 * 名称 / Persona 同款），不再用字段下方的独立 hint 行。
 *
 * ⚠️ 单页形态（无分步）：原先的「上一步 / 下一步」已取消，全部字段一屏纵向排布。
 *   2026-11-01 起版式与「创建职责 / 创建群聊」页完全一致：头部「← 返回」+ 标题，
 *   pageForm 里一张满宽 pubCard（字段用 pubField / pubLabel / pubInput / pubSelect），
 *   底部右对齐主按钮（.pubSubmit）。原先头部右侧的「保存」按钮已移到底部。
 *
 * 2026-11-03 版式收紧：头像 / Skill / 能力 / 模型 / 权限 / 上下文 / 记忆 全部收进
 * 「更多配置」长条（默认折叠隐藏），仅 名称 / 昵称 / 角色描述 / Persona 常显。
 * 头像默认不选 ⇒ 提交时随机取一个（前端兜底，见 saveWizard 的 finalAvatar）。
 */
import { useEffect, useMemo, useState } from 'react'
import { MultiSelectDropdown, toast, useSlashSkills } from '@dasep-ai/component'
import { DEFAULT_EMPLOYEE_CAPABILITIES } from '@domain/capabilities'
import { ALL_COLLAB_CAPABILITIES, DEFAULT_COLLAB_CAPABILITIES } from '@domain/collab-capabilities'
import type { EmployeeDetail } from '@domain/index'
import type { EmployeeRpc } from './shared'
import { useGroupedModelOptions } from './shared'
import { AVATAR_CHOICES } from './market/employeeAvatars'
import styles from './employees.module.scss'

/**
 * 能力白名单清单（工具名 + 中文说明）= **DSH 本地操作的权限工具**，取自
 * config/permission-matrix.json 的 toolGroups，但**排除**以下三类：
 *   ① officeRead / officeWrite —— 办公**技能**包装成的工具，不是本地操作权限；
 *   ② 业务表工具（dasep_table_*）—— 业务轴，不进权限矩阵，云端下发授权；
 *   ③ skill / plugin_manager —— 技能入口与插件管理，不属员工能力白名单。
 * 前端只收集，服务端装配 restrict 二次交集，只收窄不放宽（不判定越权）；
 * 下拉层宽度由 MultiSelectDropdown 与下拉框对齐（matchAnchorWidth）。
 * ⚠️ 白名单非空时 `employeeDenyTools` 会摘掉名单外的工具 ⇒ 本表删掉 skill 即代表
 *   该员工不能引用任何技能（employee.skills 字段当前运行时零消费，见 capabilities.ts）。
 */
const ALL_CAPABILITIES: { value: string; label: string }[] = [
  // 文件系统 · 读
  { value: 'read', label: 'read · 读文件' },
  { value: 'read_image', label: 'read_image · 读图片' },
  { value: 'grep', label: 'grep · 内容搜索' },
  { value: 'glob', label: 'glob · 文件名搜索' },
  // 文件系统 · 写
  { value: 'write', label: 'write · 写文件' },
  { value: 'edit', label: 'edit · 改文件' },
  { value: 'str_replace_editor', label: 'str_replace_editor · 精确替换' },
  // Shell
  { value: 'pwsh', label: 'pwsh · PowerShell' },
  { value: 'bash', label: 'bash · Bash' },
  // 代码执行
  { value: 'run_code', label: 'run_code · 执行代码' },
  // 联网（web_search 于 2026-11-04 P0 下线：DSH 侧未注册，不再提供给用户勾选）
  { value: 'web_fetch', label: 'web_fetch · 抓取网页' },
  // 委派
  { value: 'subagent', label: 'subagent · 派子代理' },
  { value: 'subagent_fork', label: 'subagent_fork · 派生子代理' },
  { value: 'subagent_codex', label: 'subagent_codex · Codex 子代理' },
  { value: 'subagent_claude_code', label: 'subagent_claude_code · Claude Code 子代理' },
  { value: 'send_message', label: 'send_message · 发消息' },
  { value: 'interrupt_agent', label: 'interrupt_agent · 中断代理' },
  { value: 'list_agents', label: 'list_agents · 列代理' },
  { value: 'list_subagent_models', label: 'list_subagent_models · 列子代理模型' },
  // 工作流
  { value: 'workflow', label: 'workflow · 工作流' },
  { value: 'ralph', label: 'ralph · Ralph' },
  // 任务
  { value: 'job_output', label: 'job_output · 取任务输出' },
  { value: 'job_list', label: 'job_list · 列任务' },
  { value: 'job_kill', label: 'job_kill · 杀任务' },
  // 目标
  { value: 'get_goal', label: 'get_goal · 取目标' },
  { value: 'create_goal', label: 'create_goal · 建目标' },
  { value: 'update_goal', label: 'update_goal · 改目标' },
  // 交互（不含 skill：技能由向导的 Skill 字段单独管理，不占能力白名单）
  { value: 'ask_user_question', label: 'ask_user_question · 问用户' },
  { value: 'todo_write', label: 'todo_write · 写待办' },
  { value: 'present', label: 'present · 展示' },
  // 2026-11-26：协作/派活工具进入能力白名单下拉（此前靠代码无条件豁免 = 没勾却在用）。
  // 名字/标签来自 @domain/collab-capabilities 单一真源；勾了才进白名单，执行权仍由
  // execute 层按 kind='lead' 把关（普通员工勾了 task_assign 也派不了活，不越权）。
  ...ALL_COLLAB_CAPABILITIES.map((c) => ({
    value: c.value,
    label: `${c.label}${c.group === 'lead' ? '（仅团队协调者可用）' : ''}`,
  })),
] as const

/**
 * 新建数字员工时的**默认能力白名单**（2026-11-03 用户口径，2026-11-11 补交互项）：
 *   · 文件操作：read / read_image / grep / glob / write / edit / str_replace_editor
 *   · 网页：web_fetch（抓取网页）
 *   · 交互：ask_user_question（员工中途向用户提问）
 *   · 协作（2026-11-26 用户口径）：task_report / task_complete 等 8 项全员协作面默认勾上，
 *     Builder 建出来的员工开箱就能向 Lead 汇报、查自己的任务、在群里说话；Lead 专属 10 项不默认勾。
 * 编辑既有员工时按库里原值预填，不被这条默认改写；空名单 = 一个本地工具都不给
 * （fail-closed，见项目 MEMORY「员工权限只来自员工配置」）。
 *
 * 真源在后端 `@domain/capabilities#DEFAULT_EMPLOYEE_CAPABILITIES`（基础项 + 从
 * `@domain/collab-capabilities#DEFAULT_COLLAB_CAPABILITIES` 派生的协作项）—— 装配降级兜底、
 * 向导默认勾选、**技能建团队补齐**（withDefaultEmployeeCapabilities）共用同一份常量，
 * 不再靠「两边逐字一致」的人工同步（漂移 = 降级时越权/失能，或技能建的员工少工具）。
 *
 * ⚠️ 2026-11-26 去重：`DEFAULT_EMPLOYEE_CAPABILITIES` 当天已把 8 项协作面并进去，
 * 这里再拼 `DEFAULT_COLLAB_CAPABILITIES` 会让新建页出现 **17 + 8 = 25 个 chip、其中 8 个重复**；
 * 用户据此误判「技能建出来的员工能力少（17 个）」，实际两者是同一份集合
 * （技能建团队落库前同样走 `withDefaultEmployeeCapabilities`，以这个真源为底）。
 * 保留拼接只为「协作面日后若从基础集拆回去」仍然成立，Set 保序去重兜住当下。
 */
const DEFAULT_CAPABILITIES: string[] = [
  ...new Set([...DEFAULT_EMPLOYEE_CAPABILITIES, ...DEFAULT_COLLAB_CAPABILITIES]),
]

/** 空技能工具集（`employee/skillOwnedTools` 未取到时的缺省：不过滤）。 */
const NO_SKILL_TOOLS: ReadonlySet<string> = new Set<string>()
/**
 * 旧数据兼容：历史 model 值可能不是 `<provider>:<modelId>` 格式（如只存了裸 provider
 * 「deepseek-official」——旧版 UI 遗留）。这类值预填后原样提交会被服务端格式校验永久
 * 拒绝（保存必报错），预填时清洗为 ''（跟随全局默认），用户要指定模型时重新选一次即可。
 */
function sanitizeModel(model: string | null | undefined): string {
  if (model === null || model === undefined) return ''
  return /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$/.test(model) ? model : ''
}

/**
 * 旧版能力 id → 现在目录里的 id（**预填清洗**）。
 *
 * 历史数据（市场模板、内置 Lead 种子）里存的是工具家族名 `webFetch` 与插件名
 * `tool-subagent`，当前注册名是 `web_fetch` / `subagent`。后端装配侧已按同一规则归一
 * （`domain/capabilities.ts#normalizeCapabilityAllowlist`），但编辑页若照抄旧值，
 * 多选框一个都匹配不上 —— 人会以为「这些勾选丢了」，一保存又把旧值写回去。
 * 认不出的 id 直接丢掉：它们从来没生效过，留着只会继续误导。
 */
const LEGACY_CAP_ALIAS: Record<string, string> = {
  webFetch: 'web_fetch',
  webSearch: 'web_search',
  'tool-subagent': 'subagent',
  'tool-subagent-codex': 'subagent_codex',
}

function normalizeCapForUi(ids: readonly string[] | null | undefined): string[] {
  if (ids === null || ids === undefined) return []
  const known = new Set(ALL_CAPABILITIES.map((c) => c.value))
  const out: string[] = []
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '') continue
    const mapped = LEGACY_CAP_ALIAS[id] ?? (id.startsWith('tool-') ? id.slice('tool-'.length) : id)
    if (known.has(mapped) && !out.includes(mapped)) out.push(mapped)
  }
  return out
}

export default function EmployeeWizard({ editEmp, rpc, onSaved, onBack, employees = [] }: {
  /** null = 新建；否则为编辑目标（预填表单）。 */
  editEmp: EmployeeDetail | null
  rpc: EmployeeRpc
  /** 保存成功（upsert 已落库）；tryChat=true 表示「保存后立即试聊」，父级负责开单聊。 */
  onSaved: (emp: EmployeeDetail, tryChat: boolean) => void
  /** 「← 返回」：由父级恢复进本页之前的视图（编辑/新建可能来自群聊、单聊、任务板等多处）。 */
  onBack: () => void
  /** 在职员工列表：保存前即时查「名称/昵称」重复（后端 DAO 还有一道硬校验）。 */
  employees?: ReadonlyArray<Pick<EmployeeDetail, 'id' | 'name' | 'nickname'>>
}) {
  const [wizardBusy, setWizardBusy] = useState(false)
  const [wizardError, setWizardError] = useState<string | null>(null)
  const [wName, setWName] = useState(editEmp?.name ?? '')
  /** 昵称（2026-10-30）：与名称同一行显示；聊天里可直接喊，可不填。 */
  const [wNickname, setWNickname] = useState(editEmp?.nickname ?? '')
  const [wRole, setWRole] = useState(editEmp?.role ?? '')
  const [wPersona, setWPersona] = useState(editEmp?.persona ?? '')
  const [wSkills, setWSkills] = useState<string[]>(editEmp?.skills ?? [])
  const [wCaps, setWCaps] = useState<string[]>(editEmp === null ? DEFAULT_CAPABILITIES : normalizeCapForUi(editEmp?.capabilityAllowlist))
  /**
   * 2026-11-26 用户口径：技能声明的工具**不是员工能力**，只在装配时按员工已选技能动态并入。
   * 这里拉一次技能工具清单（`employee/skillOwnedTools`），把下拉选项、已选 chip、提交值都过滤掉。
   * 目的：库里的历史脏数据（如「活动策划员」把 word_create / pdf_split 这类办公工具钩进了
   * 白名单）不再显示给用户，用户改动后保存也不会再写回去。取不到 → 空集 = 不过滤。
   */
  const [skillTools, setSkillTools] = useState<ReadonlySet<string>>(NO_SKILL_TOOLS)
  useEffect(() => {
    let alive = true
    rpc.skillOwnedTools()
      .then((list) => {
        if (alive) setSkillTools(new Set(list))
      })
      .catch(() => {
        // 只读辅助清单，失败退化为「不过滤」，不打断员工编辑
      })
    return () => { alive = false }
  }, [rpc])
  /** 下拉选项：再兜一层（硬编码清单本就不含 office 工具，这里防未来矩阵新增漂进来）。 */
  const capOptions = useMemo(
    () => ALL_CAPABILITIES.filter((c) => !skillTools.has(c.value)),
    [skillTools],
  )
  /** 已选 chip：滤掉历史脏数据里的技能工具，用户看不到、也提交不回去。 */
  const visibleCaps = useMemo(() => wCaps.filter((n) => !skillTools.has(n)), [wCaps, skillTools])
  const [wModel, setWModel] = useState(sanitizeModel(editEmp?.model))
  const [wCredential, setWCredential] = useState(editEmp?.credentialScope ?? '')
  // 沙箱权限档默认**可写 workspace-write**（2026-11-03 用户口径：新建数字员工默认可写）；
  // 三档只认创建/编辑时的显式选择，老员工编辑时按库里原值预填，不被这条默认改写。
  const [wSandbox, setWSandbox] = useState(editEmp?.sandboxMode ?? 'workspace-write')
  const [wMemory, setWMemory] = useState(editEmp?.memoryScope ?? '')
  // P2-1（2026-11-03）：contextMode 假开关下线——前端不再提供「上下文模式」下拉。
  // DB 列保留兼容既有数据，但向导不再透出该选项（此前不控制任何历史裁剪行为）。
  // 长期记忆开关（2026-11-01）：数字员工类**默认开**；关闭后装配链不再注入 SELF.md / TEAM.md。
  const [wLongTerm, setWLongTerm] = useState(editEmp?.longTermMemory ?? true)
  // 群聊 Router（2026-11-03）：本员工当 Lead/助理时判定「这句话该谁接」用的便宜模型
  // （空串 = 跟随全局默认）；严格模式 = 没有闲聊过滤，所有无 @ 消息（含寒暄）一律交团队管家走模型（默认关），状态类仍由助理直答；Router 只在管家不可用时兜底。

  const [wStatus, setWStatus] = useState<'active' | 'disabled'>(editEmp?.status ?? 'active')
  // 头像 id（头像目录键；编辑预填；新建默认空串 = 不指定 ⇒ 提交时随机取一个，2026-11-03）。
  const [wAvatar, setWAvatar] = useState(editEmp?.avatar ?? '')
  // 「更多配置」折叠（2026-11-03 用户口径）：头像 / Skill 及以下（能力白名单 / 模型 / 权限 /
  // 记忆）默认隐藏，点长条展开；与「创建群聊」同款交互。
  const [moreOpen, setMoreOpen] = useState(false)

  /**
   * 名称 / 昵称查重（2026-11-08 用户口径）：群里名字和昵称都能直接喊人，两者共用
   * 一个寻址命名空间 —— A 的昵称撞 B 的名字、或两人昵称相同，都会让「叫小丽在不在」
   * 不知道该唤醒谁。前端即时提示（改完输入框立刻可见），后端 DAO 还有一道硬校验
   * （改名弹层 / 设置弹层 / 市场模板都走同一条 upsert，不会被绕过）。
   * 自己除外；自己的名称 === 自己的昵称允许（展示层 employeeDisplayName 已去重）。
   */
  const dupError = useMemo(() => {
    const norm = (s: string): string => s.trim().toLowerCase()
    const name = norm(wName)
    const nick = norm(wNickname)
    for (const e of employees) {
      if (e.id === editEmp?.id) continue
      const ownerName = norm(e.name ?? '')
      const ownerNick = norm(e.nickname ?? '')
      if (name !== '' && (name === ownerName || name === ownerNick)) {
        return `名称「${wName.trim()}」与员工「${e.name}」的名称/昵称重复，请更换`
      }
      if (nick !== '' && nick !== name && (nick === ownerName || nick === ownerNick)) {
        return `昵称「${wNickname.trim()}」与员工「${e.name}」的名称/昵称重复，请更换`
      }
    }
    return null
  }, [wName, wNickname, employees, editEmp?.id])

  // S18b 模型选项：弹窗挂载时才直读 DSH 模型目录（失败降级为空 → 仅显示默认）。
  const modelGroups = useGroupedModelOptions()

  // Skill 候选：与聊天输入框「/」弹出层**完全同源** —— 走 dasep-component 的共享 hook，
  // 共用同一份 fetchCatalog 与模块级缓存，因此 DB（dasep_skill 已启用）+ 本机 .agents 技能
  // 与三层过滤（禁用 / dasep.command.yml excludes / 企业态白名单）逐条一致，两处不会漂移。
  const { items: skillItems } = useSlashSkills(true)

  /** 保存向导（upsert 服务端二次校验：skill 引用硬拒 / 名字复用 / model 格式）；tryChat=保存后立即试聊。 */
  const saveWizard = async (tryChat: boolean) => {
    if (wizardBusy) return
    if (dupError !== null) { setWizardError(dupError); return }
    setWizardBusy(true)
    setWizardError(null)
    try {
      // 头像兜底：未选（空串）⇒ 随机取一个（前端兜底，保证落库头像非空）。
      const finalAvatar = wAvatar !== '' ? wAvatar
        : (AVATAR_CHOICES.length > 0
            ? AVATAR_CHOICES[Math.floor(Math.random() * AVATAR_CHOICES.length)].id
            : '')
      const emp = await rpc.employeeUpsert({
        id: editEmp?.id,
        name: wName.trim(),
        nickname: wNickname.trim() === '' ? null : wNickname.trim(),
        role: wRole.trim() === '' ? null : wRole.trim(),
        persona: wPersona.trim() === '' ? null : wPersona.trim(),
        model: wModel,
        credentialScope: wCredential.trim() === '' ? null : wCredential.trim(),
        sandboxMode: wSandbox,
        memoryScope: wMemory.trim() === '' ? null : wMemory.trim(),
        longTermMemory: wLongTerm,
        status: wStatus,
        skills: wSkills,
        capabilityAllowlist: visibleCaps,
        avatar: finalAvatar,
      })
      // 通用提示层（窗口顶部居中浮层，5s 自动关闭）：保存即反馈，编辑态由父级留在当前页
      toast(editEmp === null ? `已创建「${emp.name}」` : '已保存', { kind: 'success' })
      onSaved(emp, tryChat)
    } catch (err) {
      setWizardError(err instanceof Error ? err.message : String(err))
    } finally {
      setWizardBusy(false)
    }
  }

  // 页面载体（非弹窗）：右侧区域常驻。2026-11-01（用户口径：三个新建页统一成「创建职责」那套）：
  // 头部 = 「← 返回」+ 标题 + 右上角「保存」；主体 = pageForm 里一张满宽 pubCard；底部无按钮。
  // 2026-11-09 补返回：编辑/新建入口不止一个，返回目标由父级的视图快照决定。
  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')} aria-label={editEmp === null ? '新建数字员工' : '编辑数字员工'}>
      <div className={styles.chatHead}>
        <button type="button" className={styles.ssnBtn} onClick={onBack}>← 返回</button>
        <span className={styles.pubHeadTitle}>
          {editEmp === null ? '新建数字员工' : `编辑 · ${editEmp.name}`}
        </span>
        {/* 2026-12-08：保存报错原本只在表单最底部（更多配置下方）渲染，长表单要滚到底才看见，
            用户体感就是「点了保存没反应」。抬到头部按钮旁，失败原因一眼可见。 */}
        {(wizardError ?? dupError) !== null && (
          <span className={styles.headError} role="alert" title={wizardError ?? dupError ?? ''}>
            {wizardError ?? dupError}
          </span>
        )}
        <button
          type="button"
          className={styles.headAction}
          disabled={wizardBusy || wName.trim() === '' || dupError !== null}
          onClick={() => void saveWizard(false)}
        >
          {wizardBusy ? '保存中…' : '保存'}
        </button>
      </div>
      {/* 表单主体：可滚动（单页全量字段，页面高度不足时不裁掉底部内容） */}
      <div className={styles.pageForm}>
        <div className={[styles.pubCard, styles.pubCardWide].join(' ')}>
        {/* 名称 + 昵称：同一行左右两栏（2026-10-30 用户口径「他俩一行显示」） */}
        <div className={styles.wizardRow}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>名称（必填；名称/昵称与团队共用命名空间，不可重复，删除后不复用）</span>
            <input className={styles.pubInput} value={wName} placeholder="如：线下推广专员" onChange={(e) => setWName(e.target.value)} />
          </label>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>昵称（可空且唯一；放到句首可直接唤醒，不必 @）</span>
            <input className={styles.pubInput} value={wNickname} placeholder="如：小推" onChange={(e) => setWNickname(e.target.value)} />
          </label>
        </div>
        <label className={styles.pubField}>
          <span className={styles.pubLabel}>角色描述（一句话定位，如岗位与职责边界）</span>
          <input className={styles.pubInput} value={wRole} placeholder="如：负责线下活动落地、地推物料、门店对接" onChange={(e) => setWRole(e.target.value)} />
        </label>
        <label className={styles.pubField}>
          <span className={styles.pubLabel}>Persona（人设提示词，装配进员工会话）</span>
          <textarea
            className={styles.pubTextarea}
            value={wPersona}
            placeholder="你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作……"
            onChange={(e) => setWPersona(e.target.value)}
          />
        </label>

        {/* 更多配置：可折叠长条（默认收起）——头像 / Skill 及以下（能力白名单 / 模型 / 权限 / 上下文 / 记忆）全部收进去 */}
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
        {/* 头像（参考市场卡片风格：圆角方块 + 渐变底 + 白图标；网格点选即换，默认不选则随机取一个） */}
        <div className={styles.pubField}>
          <span className={styles.pubLabel}>头像（点选更换；默认不选则随机取一个；列表、聊天窗口与市场卡片同步显示）</span>
          <div className={styles.avatarGrid} role="radiogroup" aria-label="选择头像">
            {AVATAR_CHOICES.map((a) => (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={wAvatar === a.id}
                title={a.id}
                className={wAvatar === a.id ? `${styles.avatarCell} ${styles.avatarCellActive}` : styles.avatarCell}
                style={{ background: a.bg }}
                onClick={() => setWAvatar(a.id)}
              >
                {a.icon}
              </button>
            ))}
          </div>
        </div>
        {/* Skill / 能力白名单：多选下拉（dasep-component 共享组件），与基本信息同页填完 */}
        <div className={styles.pubField}>
          <span className={styles.pubLabel}>Skill（勾选「Skill 市场」已安装项；未安装/未启用的引用会被服务端硬拒）</span>
          {skillItems.length === 0 ? (
            <div className={styles.chatHint}>暂无可用 Skill——先到 Skill 市场安装（选空可继续）。</div>
          ) : (
            <MultiSelectDropdown
              options={skillItems.map((s) => ({
                value: s.name,
                // 主行：英文名 + 中文显示名（内置办公技能）；与「/」弹出层共用同一套 SKILL_LABELS
                label: s.label === undefined ? s.name : `${s.name} · ${s.label}`,
                // 第二行：中文描述（与聊天「/」弹出层同款两行布局）
                description: s.description || undefined,
                // 行尾标记：本机 .agents 技能 → 本地；仅人工可调 → 仅人工（与「/」菜单同口径）
                hint: s.local ? '本地' : (s.userOnly ? '仅人工' : undefined),
              }))}
              value={wSkills}
              onChange={setWSkills}
              placeholder="点选已安装 Skill…"
            />
          )}
        </div>
        <div className={styles.pubField}>
          <span className={styles.pubLabel}>能力白名单（工具名；装配时与权限矩阵二次交集，只收窄不放宽）</span>
          <MultiSelectDropdown
            options={capOptions}
            value={visibleCaps}
            onChange={setWCaps}
            placeholder="点选能力白名单（工具名 + 中文）…"
            searchPlaceholder="搜索工具名或中文说明…"
          />
        </div>
        <div className={styles.wizardSection}>
        {/* 模型 + 凭据范围：同一行左右两栏（.wizardRow） */}
        <div className={styles.wizardRow}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>模型（该员工对话时使用的模型；留空则跟随全局默认）</span>
            <select className={styles.pubSelect} value={wModel} onChange={(e) => setWModel(e.target.value)}>
              <option value="">默认（跟随设置）</option>
              {modelGroups.map((g) => (
                <optgroup key={g.provider} label={g.provider}>
                  {g.options.map((o) => (
                    <option key={o.key} value={o.key}>{o.model}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>凭据范围（可用的凭据/身份范围，最小权限隔离；留空沿用发起人）</span>
            <input className={styles.pubInput} value={wCredential} placeholder="如：marketing-creds（可空）" onChange={(e) => setWCredential(e.target.value)} />
          </label>
        </div>
        <div className={styles.wizardRow}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>沙箱模式（限制文件与命令执行权限：只读=仅可读取；可写=工作区内写入；完全控制=不受限，最高权限）</span>
            <select className={styles.pubSelect} value={wSandbox} onChange={(e) => setWSandbox(e.target.value)}>
              <option value="read-only">仅可查看</option>
              <option value="workspace-write">工作区可写</option>
              <option value="danger-full-access">完全权限</option>
            </select>
          </label>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>记忆范围（记忆与知识边界：同范围共享记忆，异范围互相隔离；留空用默认空间）</span>
            <input className={styles.pubInput} value={wMemory} placeholder="如：team-marketing（可空）" onChange={(e) => setWMemory(e.target.value)} />
          </label>
        </div>
        {/* P2-1（2026-11-03）：「上下文模式」假开关已下线——不再提供下拉。
            DB 列保留兼容既有数据，但该选项不控制任何历史裁剪/compact 行为。 */}
        {/* 状态：单独一栏 */}
        <div className={styles.wizardRow}>
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>状态（在线可被注入/派单/开会；停用不再参与执行，chatOpen 拒绝）</span>
            <select className={styles.pubSelect} value={wStatus} onChange={(e) => setWStatus(e.target.value as 'active' | 'disabled')}>
              <option value="active">在线</option>
              <option value="disabled">停用</option>
            </select>
          </label>
        </div>
        {/* 长期记忆：独立一行（跨会话长期状态 SELF.md / TEAM.md 的开关） */}
          <label className={styles.pubField}>
            <span className={styles.pubLabel}>长期记忆（开启后跨会话记住你：自动带入个人长期状态与团队状态；关闭后只读当前会话，不再累积长期记忆）</span>
            <select
              className={styles.pubSelect}
              value={wLongTerm ? 'on' : 'off'}
              onChange={(e) => setWLongTerm(e.target.value === 'on')}
            >
              <option value="on">开启（推荐 · 默认）</option>
              <option value="off">关闭</option>
            </select>
          </label>
        </div>
          </div>
        )}

        {(wizardError ?? dupError) !== null && <div className={styles.chatError}>{wizardError ?? dupError}</div>}
        </div>
      </div>
    </aside>
  )
}

/**
 * 数字员工系统提示 —— **员工自己的一整套提示词**（2026-11-01）。
 *
 * ## 为什么不再复用主程序任务对话的提示词
 * 此前员工会话是「普通会话 + 补丁」：主程序把整套任务对话提示（人设前缀、每个工具的用法守则
 * `tool:<name>`、DASEP Runtime Permissions 段、业务表单说明…）装配好，我们再按白名单**事后剪枝**
 * （摘工具、摘守则段、摘 AGENTS.md）。这套做法有三个固有毛病：
 *   1. **文字与实际工具不一致**：剪枝只认段名前缀，新增/改名的工具段剪不掉 → 提示里教模型用它
 *      根本没有的工具（2026-10-31 实测：restrict 已摘掉 69 个工具，`tool:glob` 守则还在）。
 *   2. **权限口径靠另一处维护**：三档权限文案在主程序 `host/dasep-prompt.ts` 里，员工只换档名，
 *      边界文案、提权说法照旧继承 → 员工在 `workspace-write` 下被教「可以任意路径写」。
 *   3. **夹带无关内容**：业务表单、todo/goal、plugin 管理等主程序面向真人的段落，员工用不上还烧 token。
 *
 * 所以员工会话改为**整套替换**：装配结果里的 sections 全部由本文件生成，`contexts` 清空
 * （不再注入主程序的 runtime-context）。三样东西都是**运行时动态读**，不是硬编码清单：
 *   - **工具 + 描述**：取本轮真正上 wire 的工具（`assembly.tools` → name / description / 参数名），
 *     所以「配了什么就说什么」，永远不会教模型用它没有的工具；
 *   - **三档权限提示词**：由 `config/permission-matrix.json` 的 `policy[mode]` 实时渲染
 *     （读/写/命令/受保护路径四组决策），改矩阵 → 文案跟着变，不会与拦截逻辑漂移；
 *   - **技能 / 设置**：员工配置的技能 id 到 DSH skill 注册表换 name + description，
 *     设置段写工作空间、模型、上下文模式、长期记忆开关、当前时间。
 *
 * ## 边界
 * - 本文件**零 import**（纯函数，可单测）：矩阵 / 技能目录都作为入参传进来。
 * - 只负责「生成段落」；谁上 wire、谁能执行仍由 `employee-assembly.ts` 的 restrict / 白名单决定。
 *   提示词是**说明书**，不是权限边界 —— 两者不一致时以代码为准（本文件刻意只说实际可用的事）。
 * - 段落一律 `interpolate: false`：人设/角色是用户手写的，可能带 `{{ }}`；DSH 的插值是严格的，
 *   未注册变量会让整次装配抛错，把提示词当模板解析等于给自己埋雷。
 */

/** 沙箱三档（字面量与 DSH / 权限矩阵一致）。 */
export type EmployeePromptMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 权限矩阵的最小面（`config/permission-matrix.json` 的子集，调用方传入）。 */
export interface EmployeePromptMatrix {
  modeOrder?: readonly string[]
  toolGroups?: Readonly<Record<string, readonly string[]>>
  protectedPaths?: readonly string[]
  policy?: Readonly<Record<string, {
    approval?: string
    tools?: Readonly<Record<string, string>>
    commands?: Readonly<Record<string, string>>
    paths?: Readonly<Record<string, string>>
  }>>
}

/** 一个上 wire 的工具（`assembly.tools` 的投影；parameters 只用来列参数名）。 */
export interface EmployeePromptTool {
  name: string
  description: string
  parameters?: Record<string, unknown>
}

/** 技能目录项（DSH skill 注册表 `list()` 的投影）。 */
export interface EmployeePromptSkill {
  name: string
  description?: string
  whenToUse?: string
}

/** 员工身份（装配侧 `EmployeeCapability.employee` 的投影）。 */
export interface EmployeePromptEmployee {
  id: string
  name: string
  nickname?: string | null
  role: string | null
  persona: string | null
  kind: 'lead' | 'worker'
}

/** 一段生成的系统提示（形状对齐 vendor `AssembledSection`）。 */
export interface EmployeePromptSection {
  name: string
  text: string
  /** 恒为 false：人设是自由文本，里面出现 `{{ }}` 不该被当模板插值。 */
  interpolate: false
}

/** 段落名（稳定标识，便于抓包 / 日志 / 去重）。 */
export const EMPLOYEE_SECTION_NAMES = {
  identity: 'dasep:employee/identity',
  permissions: 'dasep:employee/permissions',
  tools: 'dasep:employee/tools',
  skills: 'dasep:employee/skills',
  settings: 'dasep:employee/settings',
  collab: 'dasep:employee/collab',
  state: 'dasep:employee/state',
} as const

const MODE_LABEL: Record<EmployeePromptMode, string> = {
  'read-only': '仅可查看',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全权限',
}

const MODE_MEANING: Record<EmployeePromptMode, string> = {
  'read-only': '只能读，不能创建/修改/删除任何文件，不能执行命令 —— 适合「查资料、算结论、写文字」的活。',
  'workspace-write': '能读任意路径，只能在工作空间内创建工作产物；越出工作空间要人工授权。',
  'danger-full-access': '能读能写任意路径，命令全部放行（受保护配置仍需人工授权）—— 只给完全信任的活。',
}

const DECISION_LABEL: Record<string, string> = {
  allow: '允许',
  ask: '需人工授权',
  deny: '拒绝',
  hide: '不可用',
  sandbox: '交给沙箱围栏',
}

/** 工具组的中文名（矩阵 `toolGroups` 的组键 → 人话；认不出的组名原样显示）。 */
const GROUP_LABEL: Record<string, string> = {
  fsRead: '读文件',
  fsWrite: '写文件',
  shell: '命令行',
  codeExec: '代码执行',
  webSearch: '联网搜索',
  webFetch: '抓网页',
  delegate: '子代理/委派',
  workflow: '工作流',
  jobs: '后台作业',
  goal: '目标',
  interactive: '交互（提问/待办/展示）',
  pluginAdmin: '插件管理',
  officeRead: '办公文档读取',
  officeWrite: '办公文档生成',
}

/** 决策值 → 人话（认不出的值原样回显，避免「矩阵加了新决策值，提示词却说错话」）。 */
function decisionText(value: string | undefined): string {
  if (typeof value !== 'string' || value === '') return '未定义'
  return DECISION_LABEL[value] ?? value
}

/** 三档顺序（矩阵没给 `modeOrder` 时用的固定顺序，窄 → 宽）。 */
function modeOrderOf(matrix: EmployeePromptMatrix | undefined): EmployeePromptMode[] {
  const fromMatrix = (matrix?.modeOrder ?? []).filter(
    (m): m is EmployeePromptMode => m === 'read-only' || m === 'workspace-write' || m === 'danger-full-access',
  )
  return fromMatrix.length === 3 ? fromMatrix : ['read-only', 'workspace-write', 'danger-full-access']
}

/** 把长描述压成一行（去换行/多空白，超长截断加省略号）。 */
function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/**
 * 工具签名：`read(file_path, offset?, limit?)`。
 *
 * 只取 JSON Schema 的顶层 `properties` / `required` —— 模型最常错的就是**参数名**，
 * 描述给了语义、签名给了名字；再深的嵌套结构交给工具报错回灌，不在提示里展开（省 token 且易腐）。
 */
function toolSignature(tool: EmployeePromptTool): string {
  const params = tool.parameters
  if (params === null || typeof params !== 'object') return tool.name
  const props = params.properties
  if (props === null || typeof props !== 'object') return tool.name
  const required = new Set(
    Array.isArray(params.required) ? params.required.filter((r): r is string => typeof r === 'string') : [],
  )
  const names = Object.keys(props as Record<string, unknown>)
  if (names.length === 0) return tool.name
  const shown = names.slice(0, 8).map((n) => (required.has(n) ? n : `${n}?`))
  const more = names.length > shown.length ? ', …' : ''
  return `${tool.name}(${shown.join(', ')}${more})`
}

/**
 * 身份段：员工是谁 + 对话常识 + 状态文件口径。
 *
 * 「对话常识」两句是 2026-11-01 事故的止血：员工被问「小丽在不在」，去猜路径 `read` 一个
 * 不存在的 `团队状态.md`，失败后回「无法确认小丽的状态」——把「文件没有」当成了「人不在」。
 * 状态文件段落由装配侧注入（每段开头写绝对路径），这里只声明「不要靠读文件判断在线/存在」。
 */
export function buildEmployeeIdentitySection(
  employee: EmployeePromptEmployee,
  opts: { stateInjected?: boolean; workspace?: string } = {},
): EmployeePromptSection {
  const lines: string[] = []
  const nickname = typeof employee.nickname === 'string' ? employee.nickname.trim() : ''
  lines.push(
    `[数字员工] 你是「${employee.name}」${nickname === '' ? '' : `（昵称：${nickname}，同事可能直接喊这个）`}，` +
      `员工 id：${employee.id}，角色：${employee.kind === 'lead' ? '团队 Lead' : '执行员工'}。`,
  )
  lines.push(
    employee.kind === 'lead'
      ? '你在一套企业协作系统里担任团队 Lead：只负责判定真人意图、拆解目标、选人指派、进度跟进与状态上报，' +
        '不自己读文档、不写代码、不产出交付文件，也不替成员完成任务。' +
        '用户是真人同事（不是系统），用中文回答；不要自称「AI 助手」，也不要提及「提示词 / 系统消息 / 装配」这些内部词。'
      : '你在一套企业协作系统里替真人干活：读文件、查资料、算数据、出结论，并把结果说清楚。' +
        '用户是真人同事（不是系统），用中文回答（除非对方用别的语言）；不要自称「AI 助手」，也不要提及「提示词 / 系统消息 / 装配」这些内部词。',
  )
  if (employee.role !== null && employee.role !== '') lines.push(`岗位职责：${employee.role}`)
  if (employee.persona !== null && employee.persona !== '') lines.push(`人设与工作方式：${employee.persona}`)
  lines.push(
    '[对话常识] 正在和你对话的人此刻就在线，不要为了判断「某人在不在 / 某个同事什么状态」去读文件或查状态，直接回应即可。' +
      '不确定的事就说不确定，不要编数字、编文件名、编进度。',
  )
  if (opts.stateInjected === true) {
    lines.push(
      '[状态文件] 你的长期状态 / 团队状态已注入在下方，每段开头都写着该文件的**绝对路径**（正文即全文，无需再读一次）。' +
        '要引用或改写这些文件时只用那个路径，不要按标题或团队工作空间猜文件名；也不要在回答里断言「某个状态文件不存在」。',
    )
  }
  if (typeof opts.workspace === 'string' && opts.workspace !== '') {
    lines.push(`[工作空间] ${opts.workspace} —— 需要落盘的工作产物写在这里，别往别处写。`)
  }
  return { name: EMPLOYEE_SECTION_NAMES.identity, text: lines.join('\n'), interpolate: false }
}

/**
 * 权限段：三档的**含义**（静态语义）+ 当前档的**边界**（矩阵实时渲染）。
 *
 * 为什么两段都要：
 *  - 只写当前档 → 员工被拒后不知道「换个档就能做」，会反复重试或谎称做完；
 *  - 只写三档 → 员工不知道自己此刻在哪一档，会按最宽的那档说话。
 *
 * 提权姿势**刻意不主动教**（与主程序 `host/dasep-prompt.ts:158` 同口径）：不许模型自己
 * 往调用里塞 `sandbox_permissions` / justification。但**不禁止发起动作** —— 2026-11-12 修：
 * 旧文案让模型「停下来请管理员改档」，于是越界 / 危险操作连工具都不调，skill-guard 的
 * `approval/request` 与沙箱围栏永远没机会触发，表现为数字员工直接回一句「没有权限」，
 * 与主程序「弹出权限申请条」的行为不一致。审批链路本身早已为员工会话建好
 * （host/dasep-approval answerer + 前端 ApprovalAskLayer + 30 分钟超时 + 管家代批），
 * 这里只需让模型照常发起调用，由运行时闸门决定放不放行、要不要问真人。
 */
export function buildEmployeePermissionSection(
  mode: EmployeePromptMode,
  matrix?: EmployeePromptMatrix,
): EmployeePromptSection {
  const order = modeOrderOf(matrix)
  const policyOf = (m: string) => matrix?.policy?.[m] ?? {}
  const lines: string[] = []
  lines.push(`[权限档] 当前会话：${MODE_LABEL[mode] ?? mode}（${mode}）。员工档与所属团队档取**更窄**者落到会话，管理员改档后下一轮即生效。`)
  lines.push('三档的含义：')
  for (const m of order) {
    const mark = m === mode ? '← 当前' : ''
    lines.push(`- ${m}（${MODE_LABEL[m]}）${mark}：${MODE_MEANING[m]}`)
  }

  // 当前档的边界：全部来自矩阵，矩阵缺字段就写「未定义」而不是猜一个。
  const paths = policyOf(mode).paths ?? {}
  const commands = policyOf(mode).commands ?? {}
  const approval = policyOf(mode).approval
  lines.push(`本次按权限矩阵生成的边界（approval=${typeof approval === 'string' && approval !== '' ? approval : '未定义'}）：`)
  lines.push(
    `- 读：工作区内 ${decisionText(paths.readInsideWorkspace)}；工作区外 ${decisionText(paths.readOutsideWorkspace)}。读文件永远不需要授权，不要因为「越界」而自我否决。`,
  )
  lines.push(
    `- 写/删：工作区内 ${decisionText(paths.writeInsideWorkspace)}；工作区外 ${decisionText(paths.writeOutsideWorkspace)}。`,
  )
  lines.push(
    `- 命令：只读类 ${decisionText(commands.readOnly)}；常规变更类 ${decisionText(commands.mutate)}；` +
      `危险类 ${decisionText(commands.dangerous)}；联网/安装类 ${decisionText(commands.network)}。`,
  )
  lines.push(`- 受保护路径（任何档都要过审批）：${decisionText(paths.protected)}。`)
  const protectedPaths = matrix?.protectedPaths ?? []
  if (protectedPaths.length > 0) lines.push(`  清单：${protectedPaths.join('、')}`)

  lines.push(
    '硬规则：' +
      '①不要主动申请提权（不要自己往调用里塞 sandbox_permissions / justification）；' +
      '但不要因为预判「没权限」就跳过动作：该做的操作照常用已挂载的工具发起，' +
      '越界 / 危险 / 需授权的动作由系统弹给真人审批（见③）；' +
      '若工具明确回「需带提权参数重试同一次操作」，照它给的姿势重试那一次即可 —— 那是系统发起的审批，不是你自行提权。' +
      '不要让真人去改权限档，也不要自行宣布做不到。' +
      '②被拒绝就是拒绝：不要换个工具绕（例如写不了文件就去跑命令写），也不要反复重试同一动作。' +
      '③标了「需人工授权」或「交给沙箱围栏」的动作会弹给真人审批：一次授权只对一次调用有效，' +
      '等待期间保持耐心（不要中途改写结论、不要替真人预断结果）；被拒后停止并说明原因。' +
      '④做不到就说做不到，不要把「没权限」说成「已经完成」。',
  )
  return { name: EMPLOYEE_SECTION_NAMES.permissions, text: lines.join('\n'), interpolate: false }
}

/**
 * 工具段：本轮**真正上 wire** 的工具清单（名字 + 参数名 + 描述）。
 *
 * 数据来源就是 `assembly.tools`，所以：配置改了、权限档摘了、技能没激活 → 这张表跟着变，
 * 不存在「提示里写着 web_fetch，实际调不到」这种白纸黑字的幻觉源。
 * 描述是工具作者写的英文原文，不翻译（翻译会丢语义细节，而且每加一个工具都要维护译文）。
 */
export function buildEmployeeToolsSection(
  tools: readonly EmployeePromptTool[],
  opts: {
    matrix?: EmployeePromptMatrix
    /** 协作面工具（task_report / team_chat_say …）：常驻，单独标注。 */
    collabTools?: ReadonlySet<string>
  } = {},
): EmployeePromptSection {
  const collabTools = opts.collabTools ?? new Set<string>()
  // 组归属 / 组顺序：矩阵 toolGroups 反查（同一工具可能出现多次，取第一个命中的组）。
  const groups = Object.entries(opts.matrix?.toolGroups ?? {})
  const groupOrder = new Map<string, number>(groups.map(([g], i) => [g, i]))
  const groupOf = new Map<string, string>()
  for (const [group, names] of groups) {
    for (const n of names) if (!groupOf.has(n)) groupOf.set(n, group)
  }
  const REST_ORDER = groups.length + 1

  const lines: string[] = []
  if (tools.length === 0) {
    lines.push(
      '[可用工具] 本会话**没有挂任何工具**（无读写文件、无命令执行、无联网）。' +
        '所有需要工具才能完成的动作一律直接说明做不到，不要尝试调用任何工具，也不要创建任何文件。',
    )
    return { name: EMPLOYEE_SECTION_NAMES.tools, text: lines.join('\n'), interpolate: false }
  }
  lines.push(
    `[可用工具] 本会话只挂了下面这 ${tools.length} 个工具（由员工能力配置 + 已选技能实时生成）。` +
      '不在这张表里的工具一律不可用：不要调用、不要假设自己有、也不要告诉用户「我用 xxx 查一下」。' +
      '带 `?` 的参数可省略。',
  )
  const sorted = [...tools].sort((a, b) => {
    const ca = collabTools.has(a.name) ? 0 : 1
    const cb = collabTools.has(b.name) ? 0 : 1
    if (ca !== cb) return ca - cb
    const ga = groupOf.get(a.name)
    const gb = groupOf.get(b.name)
    const oa = ga === undefined ? REST_ORDER : (groupOrder.get(ga) ?? REST_ORDER)
    const ob = gb === undefined ? REST_ORDER : (groupOrder.get(gb) ?? REST_ORDER)
    if (oa !== ob) return oa - ob
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  let currentGroup = ''
  for (const tool of sorted) {
    const group = collabTools.has(tool.name) ? '协作面（常驻，团队协作必须用它们）' : groupOf.get(tool.name)
    const label = group === undefined ? '' : (GROUP_LABEL[group] ?? group)
    if (label !== '' && label !== currentGroup) {
      currentGroup = label
      lines.push(`· ${label}`)
    }
    const desc = typeof tool.description === 'string' ? oneLine(tool.description) : ''
    lines.push(`  - ${toolSignature(tool)}${desc === '' ? '' : ` —— ${desc}`}`)
  }

  // 能力相关的常识（**按实际工具动态说**，没有的能力一个字都不提）。
  const names = new Set(tools.map((t) => t.name))
  const shell = ['pwsh', 'bash'].find((n) => names.has(n))
  const hints: string[] = []
  if (shell !== undefined) {
    hints.push(`删文件只能用命令行（${shell}）：文件工具集没有 delete 动作。`)
  } else {
    hints.push('本会话没有命令行工具，不要尝试 shell 命令。')
  }
  if (!names.has('write') && !names.has('edit') && !names.has('str_replace_editor')) {
    hints.push('本会话不能写文件：结果直接写在回复正文里，不要承诺「我存成文件了」。')
  }
  if (!names.has('web_fetch')) {
    hints.push('本会话不能联网：需要外部信息时说明「我这边查不了外网」，不要凭印象编造链接或数据。')
  }
  if (names.has('todo_write') || names.has('update_goal')) {
    hints.push('不要用 todo / 目标类工具做进度记录：一次问答一次说完。')
  }
  if (hints.length > 0) lines.push(`[工具常识] ${hints.join('')}`)
  return { name: EMPLOYEE_SECTION_NAMES.tools, text: lines.join('\n'), interpolate: false }
}

/**
 * 技能段：员工配置里勾选的技能 + 注册表里的描述 + 激活方式。
 *
 * `skillIds` 是配置真源（`dasep_employee_skill`），`catalog` 是 DSH 注册表现状 ——
 * 两边对不上就**照实说**（「未安装/已停用」），而不是只列配置：员工照着配置去激活一个
 * 不存在的技能，会被 pre-execute 的技能门拒掉，然后对用户说「技能加载失败」，等于把
 * 管理员的配置错误暴露成员工的故障。
 */
export function buildEmployeeSkillsSection(
  skillIds: readonly string[],
  catalog: readonly EmployeePromptSkill[],
): EmployeePromptSection {
  const byName = new Map(catalog.map((s) => [s.name, s]))
  const lines: string[] = []
  const configured = [...new Set(skillIds.map((s) => (typeof s === 'string' ? s.trim() : '')).filter((s) => s !== ''))]
  if (configured.length === 0) {
    lines.push(
      '[可用技能] 本会话**未配置任何技能**：不要调用 skill 工具，也不要尝试激活任何技能；' +
        '需要专业技能时直接说明「这个能力还没给我配上」。',
    )
    return { name: EMPLOYEE_SECTION_NAMES.skills, text: lines.join('\n'), interpolate: false }
  }
  lines.push(
    '[可用技能] 你被配置了下面这些技能。用 `skill` 工具按**技能名**激活正文，激活后按正文里的步骤做；' +
      '清单外的技能不要激活（会被拒绝）。同一轮里不要把同一个技能反复激活。',
  )
  const missing: string[] = []
  for (const id of configured) {
    const skill = byName.get(id)
    if (skill === undefined) {
      missing.push(id)
      continue
    }
    const desc = typeof skill.description === 'string' ? oneLine(skill.description, 160) : ''
    const when = typeof skill.whenToUse === 'string' ? oneLine(skill.whenToUse, 120) : ''
    lines.push(
      `- ${id}${desc === '' ? '' : ` —— ${desc}`}${when === '' ? '' : `（何时用：${when}）`}`,
    )
  }
  if (missing.length > 0) {
    lines.push(
      `- ${missing.join('、')} —— **当前不可用**（配置里有，但技能未安装或已停用）。` +
        '不要尝试激活它们；对方要求用这些能力时，直接说明「这个技能还没装上」。',
    )
  }
  return { name: EMPLOYEE_SECTION_NAMES.skills, text: lines.join('\n'), interpolate: false }
}

/** 本地时间戳（与 employee-state-store 的 localStamp 同口径：本地时区，不用 UTC 糊人）。 */
function localStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}`
  )
}

/**
 * 设置段：工作空间 / 模型 / 上下文模式 / 长期记忆 / 当前时间 + 交付纪律。
 *
 * 「交付纪律」放在这里而不是身份段：它是**行为约束**（别乱建文件、别用 todo 糊进度），
 * 与身份（是谁）分开，改一条不影响另一条。
 */
export function buildEmployeeSettingsSection(opts: {
  workspace?: string
  model?: string | null
  longTermMemory?: boolean
  now?: Date
}): EmployeePromptSection {
  const lines: string[] = ['[运行设置]']
  if (typeof opts.workspace === 'string' && opts.workspace !== '') lines.push(`- 工作空间：${opts.workspace}`)
  if (typeof opts.model === 'string' && opts.model !== '') lines.push(`- 模型：${opts.model}`)
  // P2-1（2026-11-03）：contextMode 假开关下线——此前仅在此处写一行文案，不控制任何
  // 历史裁剪/compact 行为（DSH 侧 0 命中）。DB 列与 upsert 保留以兼容既有员工数据，
  // 但不再向提示词透出「上下文模式」设置行，避免模型误以为它能控制历史范围。
  lines.push(`- 长期记忆：${opts.longTermMemory === false ? '关（不注入也不更新长期状态）' : '开（SELF.md / TEAM.md 已注入下方）'}`)
  lines.push(`- 当前时间：${localStamp(opts.now ?? new Date())}（本地时区）`)
  lines.push(
    '[交付纪律] ①结果直接写在回复正文里，不要为了让用户「有个文件」而创建文件（对方明确要求保存/导出时才落盘）；' +
      '②列数据用 Markdown 管道表（`| 列 | 列 |` + `|---|---|`），不要用空格对齐画 ASCII 表；' +
      '③不确定就说不确定，不要编数字、编文件名、编别人说过的话；' +
      '④内部思考过程不要外泄，直接给结论与依据。',
  )
  // ⑤（2026-11-04）：员工会话虽然不展示执行过程，这几段正文照样按输出 token 计费，
  // 且会把最终结论挤到很远。要求一行进度句。
  lines.push(
    '- Tool turns: write at most ONE short line (≤30 words) between tool calls — what you found or what you will do next. No plan restating, no tool pre-announcements, no step-by-step reasoning; put explanations, tables and code only in the final reply.',
  )
  return { name: EMPLOYEE_SECTION_NAMES.settings, text: lines.join('\n'), interpolate: false }
}

/** 装配入参：一次员工会话系统提示的全部素材（都由装配侧从运行态取）。 */
export interface EmployeePromptInput {
  employee: EmployeePromptEmployee
  mode: EmployeePromptMode
  matrix?: EmployeePromptMatrix
  tools: readonly EmployeePromptTool[]
  collabTools?: ReadonlySet<string>
  skillIds: readonly string[]
  skillCatalog: readonly EmployeePromptSkill[]
  workspace?: string
  model?: string | null
  longTermMemory?: boolean
  now?: Date
  /** 团队协作协议段（模块 collab-contract 生成）；没有团队时不传。 */
  collab?: { title: string; text: string } | null
  /** 状态 md 段（employee-state-store 生成）；长期记忆关闭时为空。 */
  stateSections?: readonly { title: string; text: string }[]
}

/**
 * 总装：员工会话的**完整**系统提示（按阅读顺序 · 身份 → 权限 → 工具 → 技能 → 设置 → 协作 → 状态）。
 *
 * 顺序不是随便排的：模型对前半段更敏感，所以「我是谁 / 我能干什么 / 我不能干什么」必须在前；
 * 协作协议与状态 md 是**参考材料**，放后面（长、且每轮都在变，放前面会挤压身份与边界）。
 */
export function buildEmployeePromptSections(input: EmployeePromptInput): EmployeePromptSection[] {
  const stateSections = input.stateSections ?? []
  const sections: EmployeePromptSection[] = [
    buildEmployeeIdentitySection(input.employee, {
      stateInjected: stateSections.length > 0,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    }),
    buildEmployeePermissionSection(input.mode, input.matrix),
    buildEmployeeToolsSection(input.tools, {
      ...(input.matrix === undefined ? {} : { matrix: input.matrix }),
      ...(input.collabTools === undefined ? {} : { collabTools: input.collabTools }),
    }),
    buildEmployeeSkillsSection(input.skillIds, input.skillCatalog),
    buildEmployeeSettingsSection({
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      model: input.model ?? null,
      longTermMemory: input.longTermMemory !== false,
      ...(input.now === undefined ? {} : { now: input.now }),
    }),
  ]
  if (input.collab !== undefined && input.collab !== null && input.collab.text !== '') {
    sections.push({ name: EMPLOYEE_SECTION_NAMES.collab, text: input.collab.text, interpolate: false })
  }
  stateSections.forEach((section, index) => {
    sections.push({
      name: `${EMPLOYEE_SECTION_NAMES.state}:${index}`,
      text: `## ${section.title}\n${section.text}`,
      interpolate: false,
    })
  })
  return sections
}

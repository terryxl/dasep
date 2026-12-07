/**
 * 数字员工能力纯函数 —— 判定逻辑与存储解耦（不依赖文件/库，可单测）。
 *
 * 能力交集：员工能力白名单 × 可见工具集（权限档 × 任务档 light/strong × 技能轴 的可见集由
 * 调用方给出）。**只有员工真正可见的工具才算能力**（light 档会把非 LIGHT_TOOL_IDS 全摘）。
 *
 * skill 引用硬拒：员工配置引用的 skill 必须已安装且启用（dasep_skill enabled=1）；
 * 缺失列表由本函数纯计算，DAO/RPC 层据其抛错。
 */
import type { EmployeeStatus } from './types.ts'
// 2026-11-27 解耦：协作面默认值不再在本文件硬编码第二份，统一从 collab-capabilities
// 的标签表派生（下拉展示 / 向导默认勾选 / 技能建团队补齐 共用同一个真源）。
import { DEFAULT_COLLAB_CAPABILITIES } from './collab-capabilities.ts'

/** 员工能力白名单 ∩ 可见工具集（有序、去重，保留 allowlist 顺序）。 */
export function intersectCapabilities(
    allowlist: readonly string[],
    visible: ReadonlySet<string> | readonly string[],
): string[] {
    const visibleSet = visible instanceof Set ? visible : new Set(visible)
    return [...new Set(allowlist)].filter((tool) => visibleSet.has(tool))
}

/** skill 引用硬拒（纯函数）：返回不在 installed（已安装且启用）集合中的 skillId，去重保序。 */
export function missingSkillReferences(
    skillIds: readonly string[],
    installed: ReadonlySet<string> | readonly string[],
): string[] {
    const installedSet = installed instanceof Set ? installed : new Set(installed)
    return [...new Set(skillIds)].filter((id) => !installedSet.has(id))
}

/**
 * 能力白名单归一：把「组名 / 旧版 id」展开成**真实的工具名**。
 *
 * ## 为什么需要（2026-11-01 事故：配了 5 个工具只生效 3 个）
 *
 * 早期版本的白名单里存的是**工具家族名**（`webFetch`）和插件名（`tool-subagent`），
 * 而现在的工具注册名是 `web_fetch` / `subagent`。`employeeDenyTools` 只做字面匹配，
 * 于是这两个条目**既不匹配任何已注册工具、也不会报错** —— 模型只拿到 read/write/edit，
 * 而 prompt 里却写着「你可以用 webFetch」→ 两处都在骗人。
 *
 * 归一规则（顺序即优先级）：
 *  1. 命中权限矩阵的 `toolGroups` 组名（`fsRead` / `webFetch` / `delegate` …）→ 展开成该组工具；
 *  2. 旧版 `tool-xxx` → `xxx`（`tool-subagent` → `subagent`）；
 *  3. 大小写不敏感再匹配一次组名（`webfetch` → `webFetch` 组）；
 *  4. 其余原样保留（本来就是真实工具名）。
 *
 * ⚠️ 本文件保持**零 import**（host 以跨包相对路径直读）：矩阵的 toolGroups 由调用方传入。
 */
export function normalizeCapabilityAllowlist(
    allowlist: readonly string[],
    groups: Readonly<Record<string, readonly string[]>> = {},
): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    const push = (name: string): void => {
        const n = name.trim()
        if (n === '' || seen.has(n)) return
        seen.add(n)
        out.push(n)
    }
    const groupKeys = Object.keys(groups)
    for (const raw of allowlist) {
        const entry = typeof raw === 'string' ? raw.trim() : ''
        if (entry === '') continue
        const direct = groups[entry]
        if (direct !== undefined && direct.length > 0) {
            direct.forEach(push)
            continue
        }
        if (entry.startsWith('tool-')) {
            push(entry.slice('tool-'.length))
            continue
        }
        const lower = entry.toLowerCase()
        const groupKey = groupKeys.find((k) => k.toLowerCase() === lower)
        const byCase = groupKey === undefined ? undefined : groups[groupKey]
        if (byCase !== undefined && byCase.length > 0) {
            byCase.forEach(push)
            continue
        }
        push(entry)
    }
    return out
}

/**
 * 新建员工时的默认能力白名单（2026-11-03 用户口径，2026-11-11 补交互项，
 * 2026-12-07 补 shell 工具）。
 *
 * 基础项 = 文件读写（read/read_image/grep/glob/write/edit/str_replace_editor）+ 联网（web_fetch）
 *   + shell（pwsh/bash，2026-12-07 用户口径：产出型岗位默认要能跑 npm install / npm run build；
 *     无 shell 的员工接到构建任务只能回「接不了」，随后被误判为业务错误转死信）。
 * 交互项 = ask_user_question（员工中途向用户提问；权限矩阵 interactive 组三档 allow）。
 * web_search 于 2026-11-04 P0 下线：DSH 侧未注册（需 DeepSeek 官方 key），留着只会是无效白名单项。
 *
 * ⚠️ shell 能否真正执行仍由**权限档**决定：read-only 档在权限矩阵里是 hide，勾了也用不了；
 *   workspace-write / danger-full-access 才是 allow。这里只保证「默认勾选、不因白名单被摘」。
 *   任务复杂度档（light）对员工白名单里的工具做了豁免（host/dasep-auto-tool-profile.ts
 *   #employeeKeepForSync），所以默认勾上后 light 档也不会把它藏掉。
 *
 * 前端新建向导经 `@domain/capabilities` **直接引用本常量**（2026-11-11 起不再各存一份）：
 * 那边是「新建向导默认勾选」，这边是「装配降级兜底」（员工库读不到那一轮按这份默认收窄）。
 * 对话模式建员工（team-builder 草案 / employee_create 预填）走 withDefaultEmployeeCapabilities，
 * 同样以本常量为底 —— 两个入口默认集完全一致。
 * ⚠️ 运行时基础交互工具（ask_user_question / present）另由 dasep-common 的
 * `keepBaseInteractionTools` 常驻豁免，二者不冲突：这里是「默认勾什么」，那里是「一定给什么」。
 */
export const DEFAULT_EMPLOYEE_CAPABILITIES: readonly string[] = [
    'read', 'read_image', 'grep', 'glob', 'write', 'edit', 'str_replace_editor',
    'web_fetch',
    // 2026-12-07：产出型岗位默认要有命令行（npm install / build、跑测试、产出 dist）。
    // 权限矩阵 shell 组 = ["pwsh", "bash"]；两个都列，DSH 注册哪个就生效哪个。
    'pwsh', 'bash',
    // 2026-11-11：员工中途向用户提问（权限矩阵 interactive 组，三档 allow）。
    // 白名单制下不列进来 ⇒ employeeDenyTools 会把工具摘掉，员工问不出来。
    'ask_user_question',
    // 2026-11-27 解耦：全员协作面不再在这里硬编码第二份，统一从 collab-capabilities
    // 的标签表派生。下拉展示 / 向导默认勾选 / 技能建团队补齐共用同一真源，
    // 新增协作工具时不会出现「页面勾得到但技能建的员工没有」的漂移。
    // Lead 专属 10 项不在此列（只有管家默认勾，见 BUILTIN_LEAD_DEFAULT_CAPABILITIES）。
    ...DEFAULT_COLLAB_CAPABILITIES,
]

/**
 * 创建期把**完整默认集**（基础工具 + 协作面）并入白名单（2026-11-26 修复）。
 *
 * 只给「新建」链路用（技能建团队草案校验 + 落库兜底）：模型只从权限矩阵挑工具，
 * 既挑不全协作面、也常漏掉基础读写工具 —— 2026-11-26 用户实报「技能建的普通员工
 * 基础工具全没了」，根因是此前只补了 8 项协作（`withDefaultCollabCapabilities`），
 * 基础项 read/grep/glob/write/edit 一个没补。本函数以 DEFAULT_EMPLOYEE_CAPABILITIES
 * 为底（它就是向导默认勾选的那份真源），再把调用方显式给的工具并进来，去重保序。
 *
 * ⚠️ 存量员工编辑**绝不调用**：用户手工取消的勾选必须保持取消（「没选严禁自动加」）。
 */
export function withDefaultEmployeeCapabilities(list: readonly string[]): string[] {
  const out = [...DEFAULT_EMPLOYEE_CAPABILITIES]
  for (const raw of list) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name !== '' && !out.includes(name)) out.push(name)
  }
  return out
}

/**
 * 2026-11-26 用户口径：**技能声明的工具不进能力白名单**（不落库、不进下拉）。
 *
 * 为什么：技能工具的唯一来源应当是「员工选了哪个技能」—— 装配时按 skills 动态并入
 * （{@link effectiveEmployeeTools}），落库会把它变成第二套真源：
 *   - 取消技能后工具仍留在 `dasep_employee_capability`，员工照旧能用；
 *   - 技能包（skill-pack.json）与权限矩阵各写一份，改一处漏一处。
 *
 * 口径来源：`ownedTools` = 技能包里**所有**技能声明的工具并集（host 从 skill-pack.json 算，
 * 与 `skillToolNames` 同一份数据）。不按员工当前技能过滤 —— 判断的是「这个工具名是否由技能
 * 提供」，与员工绑没绑无关；绑没绑只影响装配时给不给。
 *
 * 纯函数、零依赖：写库链路（employee upsert / market adopt / team provision）与前端下拉
 * 过滤共用同一规则，避免各写一份。
 */
export function stripSkillOwnedTools(list: readonly string[], ownedTools: ReadonlySet<string>): string[] {
  if (ownedTools.size === 0) return [...list]
  const out: string[] = []
  for (const name of list) {
    if (ownedTools.has(name)) continue
    if (out.includes(name)) continue
    out.push(name)
  }
  return out
}

/**
 * 白名单里「不在册」的条目（拼写错误 / 已下线 / 越权）。
 *
 * 在册口径 = 权限矩阵 `toolGroups` 展开的真实工具名 ∪ `extraAllowed`（协作工具、技能声明的工具）∪
 * `mcp__*`（外部 connector 工具，名字由 MCP server 决定，不进矩阵）。
 *
 * 为什么必须校验（S23 管理面）：矩阵只做**运行时裁剪**，一个拼错的 `reed` 会被静默丢弃 →
 * UI 上勾着、模型拿不到，用户以为配好了。管理写入口就该硬拒并指出具体名字。
 */
export function unknownCapabilities(
    allowlist: readonly string[],
    catalog: ReadonlySet<string> | readonly string[],
    extraAllowed: ReadonlySet<string> | readonly string[] = [],
): string[] {
    const known = catalog instanceof Set ? catalog : new Set(catalog)
    const extra = extraAllowed instanceof Set ? extraAllowed : new Set(extraAllowed)
    const out: string[] = []
    for (const raw of allowlist) {
        const name = typeof raw === 'string' ? raw.trim() : ''
        if (name === '' || known.has(name) || extra.has(name) || name.startsWith('mcp__')) continue
        if (!out.includes(name)) out.push(name)
    }
    return out
}

/** 状态字面量归一：只认 active/disabled，脏值回落 active（与 DB 默认一致）。 */
export function normalizeEmployeeStatus(value: unknown): EmployeeStatus {
    return value === 'disabled' ? 'disabled' : 'active'
}

/**
 * 员工能力裁剪的 deny 集合（S7 员工会话 restrict 用）。
 *
 * 语义（**白名单制，缺省即无权限**）：员工能用哪些本地工具**只由创建/编辑员工时的
 * `capabilityAllowlist` 决定**。名单为空 = 没配 = 一个本地工具都不给（deny 全部已注册工具），
 * 不再「继承会话默认工具集」。
 *
 * 为什么改成 fail-closed（2026-11-01 用户口径）：旧实现 empty → 不裁，等于「新建员工默认
 * 拿到全量本地工具（含 shell / write / 网络）」—— 员工是自动跑长任务的，一旦有人忘了配，
 * 它就能往任何可写目录写文件。权限这种东西，漏配必须收敛到「什么都不能做」，
 * 而不是「什么都能做」。
 *
 * ⚠️ 调用方拿 `ctx.tools.schemas(agent)` 的真实注册名传 `registered`（restrict 对未注册名会抛）；
 * `run_code` 等 vendor 拒收名由调用方另行剔除，不在本函数职责内。
 * （P2/S30 协作工具的常驻豁免由调用方在结果上做减法，逻辑归 dasep-employee 模块 —— 本层不感知。）
 */
export function employeeDenyTools(
    registered: readonly string[],
    allowlist: readonly string[],
): string[] {
    const allow = new Set(allowlist)
    return [...new Set(registered)].filter((n) => !allow.has(n)).sort()
}

/**
 * 员工会话的「有效工具集」= 本地工具白名单 ∪ 已选技能声明的工具 ∪ `skill` 入口。
 *
 * 两条轴都只认**员工配置**，没有第三条来源：
 *  - 本地操作工具（read / write / shell …）来自 `capabilityAllowlist`；
 *  - 技能及其工具来自 `skills`（选了哪个技能，才拿到该技能 skill-pack 声明的工具；
 *    技能清单为空 → 连 `skill` 入口都不给，否则模型能激活一个没配的技能把工具带进来）。
 *
 * 调用方传 `skillTools` = 员工已选技能在技能包里声明的工具并集（host 侧从 skill-pack.json 取）。
 * 返回去重保序数组，可直接喂 {@link employeeDenyTools}。
 */
export function effectiveEmployeeTools(
    allowlist: readonly string[],
    skills: readonly string[],
    skillTools: readonly string[],
): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const name of [...allowlist, ...skillTools]) {
        if (name === '' || seen.has(name)) continue
        seen.add(name)
        out.push(name)
    }
    // 技能入口只在「配了技能」时给：没有技能却留着 `skill`，模型会去激活一个空清单。
    if (skills.length > 0 && !seen.has(SKILL_TOOL_NAME)) out.push(SKILL_TOOL_NAME)
    return out
}

/** 技能激活入口的工具名（vendor `tool-skill` 注册名，模型靠它加载技能正文）。 */
export const SKILL_TOOL_NAME = 'skill'

/* ── 权限档（沙箱三档）────────────────────────────────────────────────────── */

/**
 * 员工会话可用的三档沙箱权限（字面量与 DSH 的 sandbox 档一致）。
 *
 * 本文件零 import（host 以跨包相对路径直读），故本地声明而不引 `@dasep-ai/common`。
 */
export type EmployeeSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

const SANDBOX_RANK: Record<EmployeeSandboxMode, number> = {
    'read-only': 0,
    'workspace-write': 1,
    'danger-full-access': 2,
}

/**
 * 库里的字符串 → 合法档：`none` 归最窄档 `read-only`（历史选项，DSH 只有三档），
 * 其余脏值 → `undefined`（交给 {@link narrowestSandboxMode} 忽略）。
 */
export function asEmployeeSandboxMode(value: unknown): EmployeeSandboxMode | undefined {
    if (value === 'none') return 'read-only'
    return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access' ? value : undefined
}

/**
 * 员工会话的最终权限档 = 员工档 ∩ 所属团队档（**取更窄者**），一个合法值都没有 → `read-only`。
 *
 * 为什么兜底是最窄档（2026-11-01）：旧实现「解析不出 → 不写」= 会话继承 store 默认档
 * （真人设置页里的默认操作权限，可能是完全控制）—— 等于没配就放大权限。
 *
 * 建会话（employee-session-service）与每轮装配（host pre-step，改档即生效）共用本函数，
 * 两条路径必须是同一份数学，否则会出现「重开会话才降权」这种静默不一致。
 */
export function narrowestSandboxMode(candidates: readonly unknown[]): EmployeeSandboxMode {
    let narrowest: EmployeeSandboxMode | undefined
    for (const raw of candidates) {
        const mode = asEmployeeSandboxMode(raw)
        if (mode === undefined) continue
        if (narrowest === undefined || SANDBOX_RANK[mode] < SANDBOX_RANK[narrowest]) narrowest = mode
    }
    return narrowest ?? 'read-only'
}

/** persona 段标题（assemble sections 里的稳定标识，便于审计与去重）。 */
export const EMPLOYEE_PROMPT_SECTION_TITLE = 'dasep:employee'

/**
 * 员工 persona 段（S7 assemble 追加的 system prompt 片）。
 *
 * ⚠️ **2026-11-01 起装配链不再用它**：员工会话改为「整套替换」，提示词由
 * `domain/employee-prompt.ts` 生成（身份 / 三档权限 / 工具目录 / 技能 / 设置分开成段）。
 * 保留本函数是为了 ① 单测（`tests/digital-employees.test.ts`）继续覆盖「人设 + 白名单声明」
 * 的旧口径；② 将来若有「只要一段 persona」的轻量场景可直接复用。改装配逻辑请改
 * employee-prompt，不要在这里加段。
 *
 * 组装 role + persona + 能力白名单声明。**白名单为空也照样声明**——写明「未配置任何本地工具」，
 * 否则模型会按平台基础提示里的工具守则去调用它根本没有的工具（旧版省略该段 = 默认「不限制」，
 * 与 fail-closed 裁剪口径相反）。
 * （P2/M10 团队协作协议段由 dasep-employee 模块导出的独立 section 承担，本层不感知。）
 *
 * 返回 `{ title, text }`，由装配层 push 进 `assembly.sections`（vendor 通用 section 形状）。
 */
export function buildEmployeePersonaSection(
    employee: { readonly id: string; readonly name: string; readonly role: string | null; readonly persona: string | null },
    allowlist: readonly string[],
    skills: readonly string[] = [],
    opts: { readonly stateInjected?: boolean } = {},
): { title: string; text: string } {
    const lines: string[] = []
    lines.push(`[数字员工角色] 你是「${employee.name}」（id: ${employee.id}）。`)
    if (employee.role !== null && employee.role !== '') {
        lines.push(`岗位职责：${employee.role}`)
    }
    if (employee.persona !== null && employee.persona !== '') {
        lines.push(`人设与工作方式：${employee.persona}`)
    }
    if (allowlist.length > 0) {
        lines.push(
            `[员工能力白名单] 本会话仅可使用以下工具：${[...new Set(allowlist)].join(', ')}。` +
                '未列出的工具一律不可用，不要尝试调用；涉及这些能力的需求应直接说明做不到或请用户换方式。' +
                '（这份清单是**实际可用**的工具名，与你想象的能力不符时以本清单为准。）',
        )
    } else {
        lines.push(
            '[员工能力白名单] 本会话**未配置任何本地工具**（无读写文件、无命令执行、无联网）。' +
                '凡是需要工具才能完成的动作一律直接说明做不到，请管理员在该数字员工的能力设置里勾选；' +
                '不要尝试调用任何工具，不要创建任何文件。',
        )
    }
    if (skills.length > 0) {
        lines.push(
            `[员工可用技能] 只能激活以下技能：${[...new Set(skills)].join(', ')}。清单外的技能一律不可用，不要尝试激活。`,
        )
    } else {
        lines.push('[员工可用技能] 本会话**未配置任何技能**，不要调用 skill 工具，也不要尝试激活任何技能。')
    }
    // 2026-11-01：员工为了回答「X 在不在」去猜路径读状态文件，read 失败后对用户说「文件不存在，
    // 无法确认」——把人正在说的话当成了查不到的事。这两句是止血：在线判断不靠文件，路径只认注入段。
    lines.push('[对话常识] 正在和你对话的人此刻就在线，不要为了判断「某人在不在」去读文件或查状态，直接回应即可。')
    if (opts.stateInjected === true) {
        lines.push(
            '[状态文件] 你的长期状态 / 团队状态已注入在下方，每段开头都写着该文件的**绝对路径**（正文即全文，无需再读一次）。' +
                '要引用或改写这些文件时只用那个路径，不要按标题或团队工作空间猜文件名；也不要在回答里断言「某个状态文件不存在」。',
        )
    }
    return { title: EMPLOYEE_PROMPT_SECTION_TITLE, text: lines.join('\n') }
}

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
                '未列出的工具一律不可用，不要尝试调用；涉及这些能力的需求应直接说明做不到或请用户换方式。',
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
    return { title: EMPLOYEE_PROMPT_SECTION_TITLE, text: lines.join('\n') }
}

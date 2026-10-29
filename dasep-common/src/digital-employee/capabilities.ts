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
 * 语义（声明式裁剪）：`capabilityAllowlist` 为空 = 未配置 → **不裁**（员工继承会话默认工具集，
 * fail-open）；非空 = 白名单，只保留名单内已注册工具，其余从模型可见清单摘除。
 *
 * ⚠️ 调用方拿 `ctx.tools.schemas(agent)` 的真实注册名传 `registered`（restrict 对未注册名会抛）；
 * `run_code` 等 vendor 拒收名由调用方另行剔除，不在本函数职责内。
 * （P2/S30 协作工具的常驻豁免由调用方在结果上做减法，逻辑归 dasep-employee 模块 —— 本层不感知。）
 */
export function employeeDenyTools(
    registered: readonly string[],
    allowlist: readonly string[],
): string[] {
    if (allowlist.length === 0) return []
    const allow = new Set(allowlist)
    return [...new Set(registered)].filter((n) => !allow.has(n)).sort()
}

/** persona 段标题（assemble sections 里的稳定标识，便于审计与去重）。 */
export const EMPLOYEE_PROMPT_SECTION_TITLE = 'dasep:employee'

/**
 * 员工 persona 段（S7 assemble 追加的 system prompt 片）。
 *
 * 组装 role + persona + 能力白名单声明；allowlist 空时省略能力段（未配置 = 不限制）。
 * （P2/M10 团队协作协议段由 dasep-employee 模块导出的独立 section 承担，本层不感知。）
 *
 * 返回 `{ title, text }`，由装配层 push 进 `assembly.sections`（vendor 通用 section 形状）。
 */
export function buildEmployeePersonaSection(
    employee: { readonly id: string; readonly name: string; readonly role: string | null; readonly persona: string | null },
    allowlist: readonly string[],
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
    }
    return { title: EMPLOYEE_PROMPT_SECTION_TITLE, text: lines.join('\n') }
}

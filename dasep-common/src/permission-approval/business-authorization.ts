/**
 * 本地授权覆盖（P1-3）：`config/business-approval.json` 的 `authorization` 段。
 *
 * ## 为什么放在审批策略文件里
 *
 * 本地只有一份「业务系统通用默认配置」（用户就认这一个文件，手改它即生效）。
 * 授权覆盖与审批是同一条链上的两段（先看能不能用，再看要不要审），放在一起，
 * 用户改一处即可完成「关掉某系统的删除 → 删除连审批单都不建」。
 * **编译成 `ApprovalPolicyDto` 时 `authorization` 段被忽略**（契约形状不变）。
 *
 * ## 语义
 *
 * 默认「登记即授权」（本地部署了工具 = 能用）。本段只做**收窄**：
 *
 * | 层级 | 键 | 说明 |
 * |---|---|---|
 * | 1（最具体） | `systems.<systemId>.tools.<toolId>` | 单个物理工具名 |
 * | 2 | `systems.<systemId>.capabilities.<capability>` | 某系统的某类能力（`delete` / `update` …） |
 * | 3 | `systems.<systemId>.defaultEffect` | 整个系统 |
 * | 4 | `authorization.defaultEffect` | 全局 |
 *
 * 命中即用，未命中回落下一层。`deny` 会落地成 `AuthorizationEntry.effect='deny'`
 * （`deny` 压过 `allow`，且执行判定 fail-closed ⇒ 直接 `block`，**不到审批**）。
 *
 * @module permission-approval/business-authorization
 */

import type { CapabilityKind } from '../schema/resource.types.ts'

export type AuthorizationEffect = 'allow' | 'deny'

/** 单系统覆盖。 */
export interface BusinessAuthorizationSystem {
    /** 该系统的默认效果（缺省回落全局） */
    defaultEffect?: AuthorizationEffect
    /** 按能力（`delete` / `update` / `create` / `export` …） */
    capabilities?: Readonly<Partial<Record<CapabilityKind, AuthorizationEffect>>>
    /** 按物理工具名（最具体） */
    tools?: Readonly<Record<string, AuthorizationEffect>>
}

/** `authorization` 段（归一化后）。 */
export interface BusinessAuthorizationConfig {
    /** 全局默认（缺省 `allow` = 现状） */
    defaultEffect: AuthorizationEffect
    systems: Readonly<Record<string, BusinessAuthorizationSystem>>
}

/** 全部能力词（用于校验配置键；写错 key 不猜、直接忽略）。 */
const CAPABILITY_KEYS: readonly CapabilityKind[] = [
    'list',
    'get',
    'create',
    'update',
    'delete',
    'export',
    'import',
]

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function effectOf(raw: unknown): AuthorizationEffect | undefined {
    return raw === 'allow' || raw === 'deny' ? raw : undefined
}

/** 归一化 `authorization` 段；结构不符返回 `undefined`（= 不覆盖，保持现状）。 */
export function normalizeBusinessAuthorization(raw: unknown): BusinessAuthorizationConfig | undefined {
    if (!isRecord(raw)) return undefined
    const systems: Record<string, BusinessAuthorizationSystem> = {}
    const rawSystems = isRecord(raw.systems) ? raw.systems : {}
    for (const [systemId, value] of Object.entries(rawSystems)) {
        const id = systemId.trim()
        if (id === '' || !isRecord(value)) continue
        const capabilities: Partial<Record<CapabilityKind, AuthorizationEffect>> = {}
        if (isRecord(value.capabilities)) {
            for (const key of CAPABILITY_KEYS) {
                const effect = effectOf(value.capabilities[key])
                if (effect !== undefined) capabilities[key] = effect
            }
        }
        const tools: Record<string, AuthorizationEffect> = {}
        if (isRecord(value.tools)) {
            for (const [toolId, effectRaw] of Object.entries(value.tools)) {
                const name = toolId.trim()
                const effect = effectOf(effectRaw)
                if (name !== '' && effect !== undefined) tools[name] = effect
            }
        }
        const entry: BusinessAuthorizationSystem = {
            ...(effectOf(value.defaultEffect) === undefined
                ? {}
                : { defaultEffect: effectOf(value.defaultEffect) as AuthorizationEffect }),
            ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
            ...(Object.keys(tools).length === 0 ? {} : { tools }),
        }
        // 三项全空的系统条目没有意义，丢掉（避免用户以为"写了就生效"）
        if (Object.keys(entry).length > 0) systems[id] = entry
    }
    const defaultEffect = effectOf(raw.defaultEffect) ?? 'allow'
    if (defaultEffect === 'allow' && Object.keys(systems).length === 0) return undefined
    return { defaultEffect, systems }
}

/**
 * 求某个工具的效果：tools > capabilities > 系统默认 > 全局默认。
 *
 * `config === undefined`（没配 / 配坏）时一律 `allow` —— 保持「登记即授权」的现状。
 */
export function resolveAssetEffect(
    config: BusinessAuthorizationConfig | undefined,
    input: { systemId: string; toolId: string; capability?: CapabilityKind },
): AuthorizationEffect {
    if (config === undefined) return 'allow'
    const system = config.systems[input.systemId]
    const byTool = system?.tools?.[input.toolId]
    if (byTool !== undefined) return byTool
    const byCapability = input.capability === undefined ? undefined : system?.capabilities?.[input.capability]
    if (byCapability !== undefined) return byCapability
    if (system?.defaultEffect !== undefined) return system.defaultEffect
    return config.defaultEffect
}

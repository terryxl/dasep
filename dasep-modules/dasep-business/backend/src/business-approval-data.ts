/**
 * 业务判定数据聚合 —— backend 执行层从**统一审批中枢**取数的唯一入口。
 *
 * ## 数据来源（fail-closed）
 *
 * 判定数据（授权 ASSETS / 审批策略 / 操作目录 / 连接器目录 / 视图目录）**不再由 backend 自持**：
 * 由 `data/business-catalog.ts` 的判定真源在启动时写类工具声明
 * （`ApprovalToolRegistration`，每条带 `policy` + `assets` / `operations` /
 * `connectors` / `views`）注册进审批中枢注册表（`getApprovalCenter().registry`）。
 *
 * 本文件把注册表快照**聚合**成判定侧一次性消费的整包。中枢未就绪 / 注册表为空 /
 * 没有任何内联 `policy` ⇒ **抛错（fail-closed）**：判定失败绝不静默放行。
 *
 * @module backend/src/business-approval-data
 */

import { getDefaultLogger } from '@dasep-ai/common'
import { getApprovalCenter, isSaasDeployment } from '@dasep-ai/core'
import { listDeployments } from '@dasep-ai/storage'
import { BUSINESS_CATALOG } from './data/business-catalog.ts'
import { businessApprovalPolicy, decideApproval, loadAllApprovalOverrides } from '@dasep-ai/common'
import type {
    ApprovalAction,
    ApprovalPolicyDto,
    AuthorizationEntry,
    ConnectorDescriptor,
    OperationDescriptor,
    PermissionScope,
    ViewDescriptor,
} from '@dasep-ai/common'

/**
 * 判定侧一次性消费的「业务判定整包」。
 *
 * `revision` 取自 `policy.revision`（`ApprovalPolicyDto extends RevisionStamp`，
 * 授权清单与策略同版）。
 */
export interface BusinessDecisionData {
    /** 当前用户被授权了什么（`allow` / `deny`）。 */
    readonly assets: readonly AuthorizationEntry[]
    /** 目录四类之①：业务系统（连接器实例）+ 模块。 */
    readonly connectors: readonly ConnectorDescriptor[]
    /** 目录四类之③：树的叶子（表单）。 */
    readonly views: readonly ViewDescriptor[]
    /** 目录四类之④：一次操作 = 一个 MCP 工具 = 一次可审批动作。 */
    readonly operations: readonly OperationDescriptor[]
    /** ★ 审批策略（所有业务声明同源，取第一条）。 */
    readonly policy: ApprovalPolicyDto
    /** 与授权同源的版本戳（= `policy.revision`）。 */
    readonly revision: string
}

/**
 * 从审批中枢注册表聚合业务判定整包（**每次判定时调用**，骨架期不缓存）。
 *
 * - 中枢未就绪 / 注册表为空 / 无内联 policy ⇒ 抛 `[approval_unavailable]`（fail-closed）；
 * - 多业务声明的 assets / operations / connectors / views 按
 *   `assetId` / `toolId` / `connectorId` / `viewId` 去重，保持注册顺序稳定；
 * - `policy` 取**第一条**带内联 policy 的声明（所有业务声明同源）。
 */
export function businessDecisionData(): BusinessDecisionData {
    const center = getApprovalCenter()
    if (center === null || center.registry.size() === 0) {
        throw new Error('[approval_unavailable] 审批中枢未就绪 / 业务判定数据未注册，本次判定失败（fail-closed）。')
    }

    const snapshot = center.registry.snapshot()
    const assets: AuthorizationEntry[] = []
    const connectors: ConnectorDescriptor[] = []
    const views: ViewDescriptor[] = []
    const operations: OperationDescriptor[] = []
    const seenAssets = new Set<string>()
    const seenConnectors = new Set<string>()
    const seenViews = new Set<string>()
    const seenOperations = new Set<string>()
    let policy: ApprovalPolicyDto | undefined

    for (const registration of snapshot.values()) {
        if (registration.assets !== undefined) {
            for (const entry of registration.assets) {
                if (seenAssets.has(entry.assetId)) continue
                seenAssets.add(entry.assetId)
                assets.push(entry)
            }
        }
        if (registration.connectors !== undefined) {
            for (const connector of registration.connectors) {
                if (seenConnectors.has(connector.connectorId)) continue
                seenConnectors.add(connector.connectorId)
                connectors.push(connector)
            }
        }
        if (registration.views !== undefined) {
            for (const view of registration.views) {
                if (seenViews.has(view.viewId)) continue
                seenViews.add(view.viewId)
                views.push(view)
            }
        }
        if (registration.operations !== undefined) {
            for (const operation of registration.operations) {
                if (seenOperations.has(operation.toolId)) continue
                seenOperations.add(operation.toolId)
                operations.push(operation)
            }
        }
        if (policy === undefined && registration.policy !== undefined) {
            policy = registration.policy
        }
    }

    // 本地形态策略恒可取（config 文件 + 内置降级）；只有云端缺下发时才 fail-closed
    const effectivePolicy = resolveEffectivePolicy(policy)
    if (effectivePolicy === undefined) {
        throw new Error('[approval_unavailable] 审批中枢未就绪 / 业务判定数据未注册，本次判定失败（fail-closed）。')
    }

    return { assets, connectors, views, operations, policy: effectivePolicy, revision: effectivePolicy.revision }
}

/**
 * 云端下发"覆盖"了本地配置时留痕（P3：覆盖日志）。
 *
 * 只在 **SaaS** 且两份 `policyRevision` 不同时打一次 info（按"本地版本 → 云端版本"去重），
 * 便于排查"我改了配置文件为什么没生效"这类疑问：答案是云端以**下发为准**。
 */
let lastOverrideNotice: string | undefined

/**
 * **策略取数唯一口径**：本地形态现取 `config/business-approval.json`，云端用装配下发的那份。
 *
 * - 本地：`businessApprovalPolicy()`（mtime 缓存）⇒ 用户手改文件后**下一次判定即生效**，不用重启；
 * - 云端：注册声明 / 装配里注入的 `policy`（云端已按「更严者胜」收敛，客户端不再裁决）。
 *
 * 两条路径（`businessDecisionData()` 聚合、`judgeTableWrite()` 的目录 state）都必须过这里，
 * 否则又会出现"页面一套、对话一套"的漂移。
 */
/**
 * **能力 id → 实际被调用的工具名**（两套 id 的唯一换算点）。
 *
 * - 能力 id（`<system>.<resource>.<kind>`，如 `sys-x.Company.create`）= 稳定身份，
 *   档位文件、页面按钮的 `toolId` 都用它；
 * - 物理工具名（`openapi_oas-sys-x_api_archive_company_add_create`）= **真正被调用的名字**，
 *   审批闸门的 `subject.toolId` 与目录 `operations[].toolId` 都是它。
 *
 * 不换算就会出现"看着放行、实际建单"（判定按能力 id 查目录查不到 ⇒ L4 规则全落空 ⇒ `defaultAction=pass`），
 * 更糟的是**档位规则永远命不中**（设置了"直接拒绝"也不生效）。换算源 = 部署清单
 * （`StoredOp.capabilityId` ↔ `StoredOp.name`），这就是它俩当初被记进清单的原因。
 */
export function engineToolIdOf(capabilityId: string): string | undefined {
    if (capabilityId === '') return undefined
    for (const dep of listDeployments()) {
        for (const op of dep.ops) {
            if (op.capabilityId === capabilityId && typeof op.name === 'string' && op.name !== '') return op.name
        }
    }
    return undefined
}

/** 把档位表里的能力 id 换成物理工具名（规则要按物理名匹配才对得上闸门）。 */
function overridesInEngineIds(): { toolId: string; effect: 'approve' | 'pass' | 'block' }[] {
    const out: { toolId: string; effect: 'approve' | 'pass' | 'block' }[] = []
    for (const entry of loadAllApprovalOverrides()) {
        // 手改文件时也可能直接写物理名 —— 目录认得就直接用，不再换算也不告警
        if (BUSINESS_CATALOG.lookupOperation(entry.toolId) !== undefined) {
            out.push({ toolId: entry.toolId, effect: entry.effect })
            continue
        }
        const engine = engineToolIdOf(entry.toolId)
        if (engine === undefined) {
            // 还没生成工具（或部署清单缺这一条）⇒ 规则先按原 id 落，等部署后再对上
            getDefaultLogger('dasep-business-store').warn('档位对应的工具尚未生成，暂时按原 id 编译', {
                where: 'dasep-modules/dasep-business/backend/src/business-approval-data.ts#overridesInEngineIds',
                fields: { capabilityId: entry.toolId, effect: entry.effect },
            })
            out.push({ toolId: entry.toolId, effect: entry.effect })
            continue
        }
        out.push({ toolId: engine, effect: entry.effect })
    }
    return out
}

export function resolveEffectivePolicy(injected: ApprovalPolicyDto | undefined): ApprovalPolicyDto | undefined {
    if (!isSaasDeployment()) {
        // 本地：全局默认（config 文件）**+ 系统/表单级自定义档位**（一个系统一个文件）。
        // 自定义档位在编译期排在最前（L1 toolId），所以它压过默认但压不过 `authorization.deny`
        // （deny 是另一道闸，在审批之前就把能力关掉）。
        const policy = businessApprovalPolicy({
            revision: injected?.revision,
            overrides: overridesInEngineIds(),
        })
        noteLocalPolicy(policy)
        return policy
    }
    if (injected !== undefined) noteCloudOverride(injected)
    return injected
}

/** 本地策略"换代"留痕（同一 `policyRevision` 只记一次；改 config / 改档位 → 多一行）。 */
let lastLocalPolicyNotice = ''
function noteLocalPolicy(policy: ApprovalPolicyDto): void {
    if (policy.policyRevision === lastLocalPolicyNotice) return
    lastLocalPolicyNotice = policy.policyRevision ?? ''
    getDefaultLogger('dasep-business-store').info('本地审批策略已生效（config/business-approval.json 编译结果）', {
        where: 'dasep-modules/dasep-business/backend/src/business-approval-data.ts#resolveEffectivePolicy',
        fields: {
            policyRevision: policy.policyRevision,
            rules: policy.rules.length,
            defaultAction: policy.defaultAction,
            overrides: loadAllApprovalOverrides().length,
        },
    })
}

/** SaaS 下"云端覆盖本地"留痕（同一组版本只记一次，避免每次判定刷日志）。 */
function noteCloudOverride(injected: ApprovalPolicyDto): void {
    const local = businessApprovalPolicy()
    if (local.policyRevision === injected.policyRevision) return
    const key = `${local.policyRevision}->${injected.policyRevision}`
    if (lastOverrideNotice === key) return
    lastOverrideNotice = key
    getDefaultLogger('dasep-business-store').info(
        '审批策略以云端下发为准（与本地 config/business-approval.json 不同版，本地改动在 SaaS 形态下不生效）',
        {
            where: 'dasep-modules/dasep-business/backend/src/business-approval-data.ts#resolveEffectivePolicy',
            fields: { localPolicyRevision: local.policyRevision, cloudPolicyRevision: injected.policyRevision },
        },
    )
}

/** 当前生效策略（本地 = 配置文件编译；SaaS = 注册表里第一条下发策略）。 */
export function effectiveBusinessPolicy(): ApprovalPolicyDto | undefined {
    let injected: ApprovalPolicyDto | undefined
    const snapshot = getApprovalCenter()?.registry.snapshot()
    if (snapshot !== undefined) {
        for (const registration of snapshot.values()) {
            if (registration.policy !== undefined) {
                injected = registration.policy
                break
            }
        }
    }
    return resolveEffectivePolicy(injected)
}

/**
 * 按工具 id 取该声明的审批策略主体（供建单取身份字段）。
 * 未注册 / 无内联 policy ⇒ `undefined`。
 */
export function businessPolicyOf(toolId: string): ApprovalPolicyDto | undefined {
    return getApprovalCenter()?.registry.get(toolId)?.policy
}

/**
 * 该工具在**自定义档位**里被设成了什么；`null` = 没设（跟随全局默认）。
 *
 * SaaS 下自定义档位整体不生效 ⇒ 恒 `null`（UI 上也就不该展示这套开关）。
 */
export function currentOverrideEffect(toolId: string): 'approve' | 'pass' | 'block' | null {
    if (isSaasDeployment()) return null
    const hit = loadAllApprovalOverrides().find((entry) => entry.toolId === toolId)
    return hit?.effect ?? null
}

/**
 * 该工具**当前实际生效**的判定动作（自定义档位优先，其次全局默认/规则）。
 *
 * 设置页上"现在是什么状态"就读它 —— 用户不需要自己推「默认是建单、我设了不审核、于是放行」。
 * 策略取不到（SaaS 还没下发）⇒ `'unknown'`，不猜。
 */
export function effectiveActionOfTool(toolId: string): ApprovalAction | 'unknown' {
    const policy = effectiveBusinessPolicy()
    if (policy === undefined || toolId === '') {
        // 算不出发放状态（SaaS 还没下发 / 空 toolId）：页面显示"未知"，同时留一行便于排查
        getDefaultLogger('dasep-business-store').warn('无法计算工具的生效审批动作（按未知处理）', {
            where: 'dasep-modules/dasep-business/backend/src/business-approval-data.ts#effectiveActionOfTool',
            fields: { toolId, hasPolicy: policy !== undefined, mode: isSaasDeployment() ? 'saas' : 'local' },
        })
        return 'unknown'
    }
    // ★ toolId 是**能力 id**（页面按钮的稳定身份），判定目录认的是**物理工具名** ⇒ 先换算。
    //   不换算时会因目录查不到 ⇒ L4 规则全落空 ⇒ 误报 `pass`（实际调用却会建单）。
    const engineId = BUSINESS_CATALOG.lookupOperation(toolId) === undefined
        ? (engineToolIdOf(toolId) ?? toolId)
        : toolId
    if (BUSINESS_CATALOG.lookupOperation(engineId) === undefined) {
        // 两套 id 都落不进目录 ⇒ **不能说"放行"**（那是把"查不到"当"不用审"）。
        // 只在"工具还没生成 / 目录还没刷新"时出现，刷新后自然消失。
        getDefaultLogger('dasep-business-store').warn('工具不在判定目录里，生效动作按未知处理', {
            where: 'dasep-modules/dasep-business/backend/src/business-approval-data.ts#effectiveActionOfTool',
            fields: { toolId, engineId },
        })
        return 'unknown'
    }
    // ★ 必须带目录：只给 `toolId` 的话 `verb` / `risk` 解析不出来，verb 规则全部落空，
    //   结果会算成 `defaultAction = pass` —— 与真实调用（带目录 ⇒ 建单）不一致。
    const verdict = decideApproval(policy, { subject: { kind: 'operation', toolId: engineId }, catalog: BUSINESS_CATALOG })
    return verdict.action
}

/**
 * **当前主体**（判断"这张单该不该我看/我批"用）。
 *
 * - 本地：`config/business-approval.json#identity`（`businessApprovalPolicy()` 现取）；
 * - SaaS：装配里下发的策略 `scope`（已按 token 求值）。
 *
 * 取不到（SaaS 还没下发）返回 `undefined` ⇒ 调用方**不做过滤**（宁可多显示，不隐藏数据；
 * 裁决侧另有 `assertCanDecide()` 兜底，见 `approval/approval-channel.ts`）。
 */
export function currentApprovalScope(): PermissionScope | undefined {
    const policy = effectiveBusinessPolicy()
    if (policy === undefined) return undefined
    // `ApprovalPolicyDto` 的头部是**扁平展开**的 `PermissionScope`（不是 `policy.scope`）
    return {
        merchantId: policy.merchantId,
        departmentId: policy.departmentId,
        ...(policy.departmentPath === undefined ? {} : { departmentPath: policy.departmentPath }),
        userId: policy.userId,
        ...(policy.userName === undefined ? {} : { userName: policy.userName }),
        ...(policy.roles === undefined ? {} : { roles: policy.roles }),
        ...(policy.teamIds === undefined ? {} : { teamIds: policy.teamIds }),
    }
}

/**
 * 业务目录（**真实数据驱动**）—— 连接器 / 表单 / 操作 / 授权 / 契约 五件套。
 *
 * ## 真源（不再有第二份手写种子）
 *
 * | 目录 | 真源 |
 * |---|---|
 * | 连接器（业务系统实例） | `dasep_business_system` 行（系统接入页维护） |
 * | 表单（叶子）+ 契约 | 已提交契约 `dasep_business_system_openapi` → `contracts/**` → `deriveFromOpenApiDocument` |
 * | 操作（MCP 工具） | **由表单能力机械展开**（见 {@link buildOperationsOf}） |
 * | 授权 | 本地 = 登记即授权（`reflect-catalog.ts` 的 `assets` 一律 `allow`）；SaaS = 租户下发 |
 *
 * 构建与注入：`index.ts#apply()` 启动时 `buildReflectCatalog(store)` → {@link setBusinessCatalogState}。
 * **表为空 = 目录为空**（没有真实系统就没有目录，不再拿示例数据充数）。
 *
 * ## 审批口径（部署形态只决定**策略从哪来**，不决定"审不审"）
 *
 * - **本地**：策略来自 `config/business-approval.json`（编译后与云端**同形**），
 *   写类照常建单，审核人 = 本人（`user:current`）；
 * - **SaaS**：策略由云端下发（同一份 `ApprovalPolicyDto` 形状）。
 *
 * 判定链是**同一条**（`judgeTableWrite` → `decideToolExecution` → 建单 → 执行）。
 *
 * 本文件只依赖 `dasep-common`（不 import dasep-core，避免测试加载连带）。
 */

import {
    resolveOperationRisk,
    type ApprovalCatalogLookup,
    type ApprovalPolicyDto,
    type AuthorizationEntry,
    type CapabilityKind,
    type ConnectorDescriptor,
    type DataScope,
    type OperationDescriptor,
    type OperationVerb,
    type ResourceSpec,
    type RiskLevel,
    type ViewDescriptor,
} from '@dasep-ai/common'

/** 授权清单 / 目录的版本戳（审批策略引用的那个值；真实目录的 revision 见 {@link businessCatalogState}）。 */
export const BUSINESS_ASSETS_REVISION = 'rev-local'

/** 一份完整的业务目录（进程内唯一实例；由启动期构建注入）。 */
export interface BusinessCatalogState {
    /** 版本戳（= 系统行 / 契约行的最大 `updated_at`；树与授权同版）。 */
    readonly revision: string
    /** 业务系统（= 连接器实例）。 */
    readonly connectors: readonly ConnectorDescriptor[]
    /** 表单（树的叶子）。 */
    readonly views: readonly ViewDescriptor[]
    /** 当前用户被授权了什么。 */
    readonly assets: readonly AuthorizationEntry[]
    /** 一次操作 = 一个 MCP 工具。 */
    readonly operations: readonly OperationDescriptor[]
    /** 每张表单的契约（`id` 已对齐 `viewId`）。 */
    readonly specs: readonly ResourceSpec[]
    /** 审批策略（两种部署形态都会注入：本地与 SaaS 同一份规则，见 `index.ts`）。 */
    readonly policy?: ApprovalPolicyDto
    /**
     * 这份目录背后的表**是否都有真实系统支撑**（生产装配 = `true`；测试 / 演示目录缺省 `false`）。
     *
     * ★ 2026-11-19 P0 止血：本地业务表（`dasep_table_update/delete`）的行来自
     *   `synthesizeRows()` 的合成数据（`MOCK-0001`…），不是上游数据。真实系统已经接入
     *   （`true`）时在它上面写 = 改假数据、上游零变化，必须拒绝并让用户走契约工具。
     *   演示目录（`false`）保持可写，否则本地 demo 的「改完再查」就废了。
     */
    readonly backedByRealSystem?: boolean
}

/** 空目录（未构建 / 没有系统时的默认值；所有消费者都容忍空）。 */
const EMPTY_STATE: BusinessCatalogState = {
    revision: BUSINESS_ASSETS_REVISION,
    connectors: [],
    views: [],
    assets: [],
    operations: [],
    specs: [],
}

let current: BusinessCatalogState = EMPTY_STATE

/** 注入/替换当前目录（启动期构建后调用；重复调用 = 重建）。 */
export function setBusinessCatalogState(next: BusinessCatalogState): void {
    current = next
}

/** 取当前目录（空目录也返回，不抛）。 */
export function businessCatalogState(): BusinessCatalogState {
    return current
}

/** 能力的展示文案（页面 / 左树 / 审核卡共用）。 */
export const CAPABILITY_LABELS: Readonly<Record<CapabilityKind, string>> = {
    list: '查询',
    get: '查看',
    create: '新建',
    update: '编辑',
    delete: '删除',
    export: '导出',
    import: '导入',
}

/** 能力的展示文案（页面 / 左树 / 审核卡共用）。 */
export function capabilityLabel(capability: CapabilityKind): string {
    return CAPABILITY_LABELS[capability]
}

/** ★ 能力 → 业务动作语义（§6.9.2 归一表：读只有一个 `query`）。 */
const VERB_OF_CAPABILITY: Readonly<Record<CapabilityKind, OperationVerb>> = {
    list: 'query',
    get: 'query',
    create: 'create',
    update: 'update',
    delete: 'delete',
    export: 'export',
    import: 'create',
}

/** 写类动作（默认走审批闸门，§1.8 L4）。 */
const WRITE_CAPS: readonly CapabilityKind[] = ['create', 'update', 'delete', 'import']

/** 目录侧默认数据范围（真实范围由租户下发；本地只给形状）。 */
const DEFAULT_SCOPE: Readonly<Record<CapabilityKind, DataScope>> = {
    list: { kind: 'all' },
    get: { kind: 'all' },
    create: { kind: 'self' },
    update: { kind: 'dept', includeSubtree: false },
    delete: { kind: 'dept', includeSubtree: false },
    export: { kind: 'dept', includeSubtree: true },
    import: { kind: 'self' },
}

/**
 * 表单目录 → 操作目录（一能力一工具）。
 *
 * 工具名**直接取表单的 `bindings`**（契约编译时已定），不在这里另起规则 ——
 * 否则「目录工具名」与「实际部署的连接器工具名」必然漂移。
 *
 * 风险等级不再"写类一律 high"：走 `@dasep-ai/common` 的
 * {@link resolveOperationRisk}（契约 `x-risk-level` → 本地配置 `defaults.<verb>.risk` → 内置兜底）。
 * `declared` 由 `reflect-catalog` 从契约里读出来（`catalog.risks`，键 = toolId）。
 */
export function buildOperationsOf(
    views: readonly ViewDescriptor[],
    options: { declared?: Readonly<Record<string, RiskLevel | undefined>> } = {},
): OperationDescriptor[] {
    const out: OperationDescriptor[] = []
    for (const view of views) {
        for (const binding of view.bindings) {
            const capability = binding.capability
            const writeLike = WRITE_CAPS.includes(capability)
            const verb = VERB_OF_CAPABILITY[capability]
            out.push({
                toolId: binding.toolId,
                connectorId: view.connectorId,
                ...(view.moduleId === undefined ? {} : { moduleId: view.moduleId }),
                action: `${view.title}.${capability}`,
                capability,
                displayName: `${CAPABILITY_LABELS[capability]}${view.title}`,
                description: `${view.title} · ${CAPABILITY_LABELS[capability]}`,
                business: { type: view.viewId, entity: view.title, idParam: 'id' },
                verb,
                writeLike,
                risk: resolveOperationRisk({
                    verb,
                    capability,
                    declared: options.declared?.[binding.toolId],
                }),
                defaultDataScope: DEFAULT_SCOPE[capability],
                upstreamScopeSupport: 'unknown',
            })
        }
    }
    return out
}

/** 目录里的表单契约（`viewId` → `ResourceSpec`）；没有契约的表单返回 `undefined`。 */
export function specOfViewId(viewId: string | undefined): ResourceSpec | undefined {
    if (viewId === undefined) return undefined
    return current.specs.find((spec) => spec.id === viewId)
}

/** `viewId` → 表单描述（树叶子）。 */
export function viewOfViewId(viewId: string | undefined): ViewDescriptor | undefined {
    if (viewId === undefined) return undefined
    return current.views.find((view) => view.viewId === viewId)
}

/** `viewId` → 连接器展示名（= 系统实例名）。 */
export function connectorDisplayNameOf(connectorId: string | undefined): string | undefined {
    if (connectorId === undefined) return undefined
    return current.connectors.find((c) => c.connectorId === connectorId)?.instanceName
}

/**
 * ★ 审批判定目录反查（`ApprovalCatalogLookup`）—— gate 的 `decideApproval(policy, subject, args, catalog)`
 * 用它反查 L4 的 `verb` / `risk`（判定器不碰 IO，由模块喂数据）。
 */
export const BUSINESS_CATALOG: ApprovalCatalogLookup = {
    lookupOperation(toolId: string) {
        const op = current.operations.find((o) => o.toolId === toolId)
        if (op === undefined) return undefined
        return {
            connectorId: op.connectorId,
            action: op.action,
            verb: op.verb,
            risk: op.risk,
        }
    },
}

/** 写类工具声明（SaaS 审批注册用；本地不注册）。 */
export function writeLikeOperations(): readonly OperationDescriptor[] {
    return current.operations.filter((op) => op.verb === 'update' || op.verb === 'delete')
}

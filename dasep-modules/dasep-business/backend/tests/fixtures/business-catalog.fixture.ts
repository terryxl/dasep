/**
 * ★★ **业务审批判定真源**（dasep-business / data）—— 资产目录 + 当前用户授权。
 *
 * ## 判定真源 vs 结构投影 vs UI 投影（改动纪律）
 *
 * 本文件是**判定真源**：授权 `BUSINESS_ASSETS` / 操作目录 `BUSINESS_OPERATIONS` / 审批策略
 * （见 `approval-policy.ts`）都以此为准。
 *
 * - **结构投影**（表单种子 SYSTEM_SEEDS / 摊平 FLAT_VIEWS / ResourceSpec 编译 / viewId 反查）
 *   在同目录 `./business-forms.ts` —— **唯一种子清单**，本文件只 import、不重复持有（避免双份种子漂移）；
 * - frontend 的 `workspaces/overview/data/permission-catalog.ts` 是 **UI 投影**（页面渲染用）。
 * ⚠️ 三处改动必须同步、且 `BUSINESS_ASSETS_REVISION` 同版。
 *
 * 形状严格按 `dasep-common` 的 `permission-approval/` 契约写（§6.3 目录四类 + §6.2 授权）。
 *
 * 本文件**只 import `dasep-common` + `./business-forms.ts`**（不 import dasep-core，避免测试加载连带）。
 */

import type {
    AuthorizationEntry,
    CapabilityKind,
    ConnectorDescriptor,
    DataScope,
    OperationDescriptor,
    OperationVerb,
    PermissionScope,
    ViewBinding,
    ViewDescriptor,
    ApprovalCatalogLookup,
} from '@dasep-ai/common'
import {
    FLAT_VIEWS,
    SYSTEM_SEEDS,
    viewIdOfSeed,
} from './business-forms.fixture.ts'
import type { FlatView } from './business-forms.fixture.ts'
import { SPECS } from './business-forms.fixture.ts'
import { setBusinessCatalogState } from '../../src/data/business-catalog.ts'
import { APPROVAL_POLICY } from '../../src/data/approval-policy.ts'

/** 表单契约目录（`ResourceSpec[]`）—— 结构投影编译产物，冻结导出名保持 BUSINESS_SPECS。 */
export { SPECS as BUSINESS_SPECS } from './business-forms.fixture.ts'

/** 授权清单 + 树的版本戳（两者必须同一版，§6.9.4 硬约束）。 */
export const BUSINESS_ASSETS_REVISION = 'rev-2026-10-17-02'

/** 能力的展示文案（页面 / 审核卡共用）。 */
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

/* ──────────────────────────────────────────────────────────── ① 目录：连接器 / 表单 / 操作 */

/** ★ 业务系统（= 连接器实例）。`systemCode` 是产品线，`instanceName` 是实例。 */
export const BUSINESS_CONNECTORS: readonly ConnectorDescriptor[] = SYSTEM_SEEDS.map((seed) => ({
    connectorId: seed.connectorId,
    systemCode: seed.systemCode,
    systemName: seed.systemName,
    instanceName: seed.instanceName,
    modules: (seed.modules ?? []).map((mod) => ({
        moduleId: mod.moduleId,
        name: mod.name,
        description: mod.description,
    })),
    /** 人可读归属串 —— **只供展示**，匹配一律用 `connectorId` / `systemCode`（§6.3.1）。 */
    displayPath: seed.instanceName,
}))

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

/** 目录侧默认数据范围（真实值由上游给；这里只为演示形状）。 */
const DEFAULT_SCOPE: Readonly<Record<CapabilityKind, DataScope>> = {
    list: { kind: 'all' },
    get: { kind: 'all' },
    create: { kind: 'self' },
    update: { kind: 'dept', includeSubtree: false },
    delete: { kind: 'dept', includeSubtree: false },
    export: { kind: 'dept', includeSubtree: true },
    import: { kind: 'self' },
}

/** ★ 每个能力 → 一个 MCP 工具名：`${connectorId}.${entity}.${capability}`。 */
function toolIdOf(seed: FlatView, capability: CapabilityKind): string {
    return `${seed.connectorId}.${seed.entity ?? seed.businessId}.${capability}`
}

/** 操作目录：**由表单能力机械展开**（一能力一工具）—— 「表单本质就是授权的 MCP」。 */
export const BUSINESS_OPERATIONS: readonly OperationDescriptor[] = FLAT_VIEWS.flatMap((seed) =>
    seed.capabilities.map((capability): OperationDescriptor => ({
        toolId: toolIdOf(seed, capability),
        connectorId: seed.connectorId,
        action: `${seed.entity ?? seed.businessId}.${capability}`,
        moduleId: seed.moduleId,
        capability,
        displayName: `${CAPABILITY_LABELS[capability]}${seed.title}`,
        description: `${seed.title} · ${CAPABILITY_LABELS[capability]}`,
        business: { type: seed.entity ?? seed.businessId, entity: seed.title, idParam: 'id' },
        verb: VERB_OF_CAPABILITY[capability],
        writeLike: WRITE_CAPS.includes(capability),
        risk: seed.risk ?? (WRITE_CAPS.includes(capability) ? 'high' : 'low'),
        defaultDataScope: DEFAULT_SCOPE[capability],
        upstreamScopeSupport: 'unknown',
    })),
)

/** 表单目录四类之③：**树的叶子**。可达性纯由 `bindings` 派生（见 `dasep-common` 的 `buildReflectTree`）。 */
export const BUSINESS_VIEWS: readonly ViewDescriptor[] = FLAT_VIEWS.flatMap((seed) => {
    const viewId = viewIdOfSeed(seed)
    if (viewId === undefined) return []
    const bindings: ViewBinding[] = seed.capabilities.map((capability) => ({
        capability,
        toolId: toolIdOf(seed, capability),
        target: 'tool',
    }))
    return [
        {
            viewId,
            connectorId: seed.connectorId,
            moduleId: seed.moduleId,
            title: seed.title,
            source: seed.fixture === undefined ? 'mcp' : 'openapi',
            capabilities: seed.capabilities,
            bindings,
        } satisfies ViewDescriptor,
    ]
})

/* ──────────────────────────────────────────────────────────── ② 当前用户授权（mock） */

/** 本部门主体（`subject` 只解释「为什么我能用」，不参与判定）。 */
const SUBJECT = { kind: 'department', id: 'dept-finance' } as const

/** 显式拒绝（§2.2：`deny` 在求值期压过 `allow`）。写在这里 = 「被拒的不展示」的样本。 */
const EXPLICIT_DENY: readonly AuthorizationEntry[] = [
    {
        assetId: 'wecom-prod',
        kind: 'connector',
        name: '企业微信（生产）',
        effect: 'deny',
        mandatory: true,
        subject: { kind: 'merchant', id: 'merchant-demo' },
        origin: 'official',
        installState: 'granted',
    },
    {
        assetId: 'feishu-prod.bitable.list',
        kind: 'operation',
        name: '多维表格 · 查询',
        effect: 'deny',
        mandatory: true,
        subject: { kind: 'merchant', id: 'merchant-demo' },
        origin: 'official',
        installState: 'granted',
    },
]

/** 未授权的表单（**fail-closed**：不写 = 不可用）。用友「报表」两条都在这 ⇒ 整模块消失。 */
const UNAUTHORIZED = new Set(['yonyou-rpt-1', 'yonyou-rpt-2'])

/**
 * 四类被审对象各自的「可见性」授权条目（§6.7：每个按钮 = 是否可见 × 是否需审核）。
 *
 * - `kingdee-prod`（连接器 allow）：裸连接器调用（name === connectorId）可见；
 * - `finance-voucher-skill`（技能 allow）：技能激活按钮可见，配合 r7（approve）→ 可操作但需审核；
 * - `finance-period-close`（提示词包 allow）：注入按钮可见，配合 r8（approve，物理接缝本期未接）。
 *
 * ⚠️ 这些条目在页面树求值（`evalAssets`）里被忽略（它只吃 operation + 连接器 deny），
 * 所以不会改变树 —— 只服务执行闸门的授权判定（deny 优先 + fail-closed）。
 */
const EXTRA_ALLOW: readonly AuthorizationEntry[] = [
    {
        assetId: 'kingdee-prod',
        kind: 'connector',
        name: '金蝶 ERP（生产）',
        effect: 'allow',
        subject: SUBJECT,
        origin: 'official',
        installState: 'granted',
    },
    {
        assetId: 'finance-voucher-skill',
        kind: 'skill',
        name: '财务凭证处理技能',
        effect: 'allow',
        subject: SUBJECT,
        origin: 'market',
        installState: 'granted',
    },
    {
        assetId: 'finance-period-close',
        kind: 'prompt',
        name: '期末结账提示词包',
        effect: 'allow',
        subject: SUBJECT,
        origin: 'local-import',
        installState: 'granted',
    },
]

/** 该表单是否被放行（mock 口径：只有报表那两条不在清单里）。 */
function isGranted(seed: FlatView): boolean {
    return !UNAUTHORIZED.has(seed.businessId)
}

/** ★ 放行条目：一能力一条（`allow`）；`list` 那条带上表单的 `fieldPolicy` / `dataScope`。 */
const ALLOW_ENTRIES: readonly AuthorizationEntry[] = FLAT_VIEWS.flatMap((seed) => {
    if (!isGranted(seed)) return []
    return seed.capabilities.flatMap((capability): AuthorizationEntry[] => {
        const assetId = toolIdOf(seed, capability)
        // 字段级 / 数据范围挂在 `list` 条目上（契约层没有 `viewId`，见文件头「待补」）
        const isList = capability === 'list'
        return [
            {
                assetId,
                kind: 'operation',
                name: `${seed.title} · ${CAPABILITY_LABELS[capability]}`,
                subject: SUBJECT,
                effect: 'allow',
                dataScope: (isList ? seed.dataScope : undefined) ?? DEFAULT_SCOPE[capability],
                ...(isList && seed.fieldPolicy !== undefined ? { fieldPolicy: seed.fieldPolicy } : {}),
                origin: seed.fixture === undefined ? 'cloud-aggregated' : 'market',
                installState: 'installed',
                highRisk: seed.risk === 'high' && WRITE_CAPS.includes(capability),
            },
        ]
    })
})

/** ★ 当前用户的授权清单 = 放行 + 显式拒绝 + 四类被审对象可见性条目。 */
export const BUSINESS_ASSETS: readonly AuthorizationEntry[] = [...ALLOW_ENTRIES, ...EXPLICIT_DENY, ...EXTRA_ALLOW]

/** 页面头部展示用：这份清单是给谁的（`PermissionScope` 目前在页面上只用到用户名）。 */
export const BUSINESS_CURRENT_SCOPE = {
    merchantId: 'merchant-demo',
    departmentId: 'dept-finance',
    departmentPath: ['dept-hq', 'dept-finance'],
    userId: 'user-chenwei',
    userName: '陈伟',
    roles: ['finance-operator'],
    teamIds: ['team-finance'],
} as const satisfies PermissionScope

/* ──────────────────────────────────────────────────────────── ③ 审批判定目录反查（gate 用） */

/**
 * ★ 审批判定目录反查（`ApprovalCatalogLookup`）—— gate 的 `decideApproval(policy, subject, args, catalog)`
 * 用它反查 L4 的 `verb` / `risk`（判定器不碰 IO，由模块喂数据）。
 */
export const BUSINESS_CATALOG: ApprovalCatalogLookup = {
    lookupOperation(toolId: string) {
        const op = BUSINESS_OPERATIONS.find((o) => o.toolId === toolId)
        if (op === undefined) return undefined
        return {
            connectorId: op.connectorId,
            action: op.toolId.slice(op.connectorId.length + 1),
            verb: op.verb,
            risk: op.risk,
        }
    },
}

/* ──────────────────────────────────────────────────────────── ④ 装进业务目录（★ 仅测试用） */

/**
 * ★ 导入本夹具 = 把这份 demo 目录装进 `data/business-catalog.ts` 的当前状态。
 *
 * 生产侧目录一律来自真实表 + 已提交契约（`buildReflectCatalog`），**不再有手写种子**；
 * 这份 demo 数据只服务审批/取数单测（判定器输入的形状需要可见的样本）。
 */
export const BUSINESS_ASSETS_REVISION_FOR_TEST = 'rev-demo-fixture'

setBusinessCatalogState({
    revision: BUSINESS_ASSETS_REVISION_FOR_TEST,
    connectors: BUSINESS_CONNECTORS,
    views: BUSINESS_VIEWS,
    assets: BUSINESS_ASSETS,
    operations: BUSINESS_OPERATIONS,
    specs: SPECS,
    policy: APPROVAL_POLICY,
})

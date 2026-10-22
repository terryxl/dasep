/**
 * ★★ **业务审批判定真源**（dasep-business / backend / approval）—— 资产目录 + 当前用户授权。
 *
 * ## 判定真源 vs UI 投影（改动纪律）
 *
 * 本文件是**判定真源**：授权 `BUSINESS_ASSETS` / 操作目录 `BUSINESS_OPERATIONS` / 审批策略
 * （见 `approval-policy.ts`）都以 backend 为准；frontend 的
 * `workspaces/overview/data/permission-catalog.ts` 是**UI 投影**（页面渲染用）。
 * **两处改动必须同步、且 `BUSINESS_ASSETS_REVISION`（= ASSETS_REVISION）同版** ——
 * 改了目录 / 授权 / 版本戳，两侧一起改，否则 UI 展示与审批判定必然漂移。
 *
 * ⚠️ 判定逻辑（`decideApproval` / `decideToolExecution`）在 `dasep-common`，本文件**只供数据**：
 * 骨架期由 `register.ts` 把这些数据随写类工具声明注册进统一审批中枢（`getApprovalCenter()`），
 * 桌面执行层再从中枢取数（B 方案：业务自建精化，gate 做通用判定）。
 *
 * ────────────────────────────────────────────────────────────────────────────
 *
 * 形状**严格按 `dasep-common` 的 `permission-approval/` 契约**写（§6.3 目录四类 + §6.2 授权），
 * 目的是让「全域数映」这页从**写死的展示数据**改成**授权的投影** ——
 * 目录回答「世界上有哪些动作」，授权回答「**这个人**能用哪些」。
 *
 * ## 两张目录表 + 一张授权表（本文件里**没有树**）
 *
 * | 导出 | 契约类型 | 回答 |
 * |---|---|---|
 * | `BUSINESS_CONNECTORS` | `ConnectorDescriptor` | 业务系统（连接器实例）+ 其模块 |
 * | `BUSINESS_VIEWS` | `ViewDescriptor` | 表单（= reflect 叶子），含 `bindings`（能力 → MCP 工具） |
 * | `BUSINESS_OPERATIONS` | `OperationDescriptor` | 一次操作 = 一个 MCP 工具 = 一个可授权动作 |
 * | `BUSINESS_ASSETS` | `AuthorizationEntry` | **当前用户**被授权了什么（含 `deny` / `dataScope` / `fieldPolicy`） |
 * | `BUSINESS_ASSETS_REVISION` | `RevisionStamp.revision` | 树与授权必须同一版（§6.9.4） |
 *
 * ⚠️ **树的形状不在这里**：`buildReflectTree()`（dasep-common）从本文件派生 ——
 * 否则树就成了第二份真源。
 *
 * ## 故意留的三处「权限差异」（用来验证可见性规则，§6.9）
 *
 * 1. **企业微信 = 连接器级 `deny`（mandatory）** ⇒ 整系统**不进树**（「不展示被拒的」）。
 * 2. **飞书 · 多维表格 = 显式 `deny`** ⇒ 该叶子不进树（飞书其余三条照常）。
 * 3. **用友 · 报表 = 两条 view 一条都没写授权**（fail-closed：无条目 = 不可用）
 *    ⇒ 「报表」模块整块消失，而用友系统本身还在。
 * 4. **用友 · 期末结账 = 目录里就没有 `list` 能力**（结账没有列表页）
 *    ⇒ 无论怎么授权都进不了树（结构原因，不是授权原因）。
 *
 * 另有 **字段级 / 数据范围**：**按表单种子声明**（`ViewSeed.fieldPolicy` / `dataScope`），
 * 由本文件挂到该表单 `list` 的授权条目上 —— 凭证管理 = `period` 只读 + `remark` 脱敏 + 本部门及下级；
 * 科目余额表 = `org` 不可见。
 *
 * ⚠️ **待补（已知契约缺口）**：`AuthorizationEntry` 没有 `viewId` 字段，而 `fieldPolicy` 是
 * **表单级**的东西 ⇒ 本 mock 把它挂在**该表单 `list` 操作**的条目上，读取方按 `bindings` 反查
 * （见 `dasep-common` 的 `viewAccess()`）。
 *
 * 本文件**只 import `dasep-common`**（不 import dasep-core，避免测试加载连带）。
 */

import type {
    AuthorizationEntry,
    CapabilityKind,
    ConnectorDescriptor,
    DataScope,
    FieldPolicy,
    OperationDescriptor,
    OperationVerb,
    PermissionScope,
    ViewBinding,
    ViewDescriptor,
    ApprovalCatalogLookup,
} from 'dasep-common'
import type { ResourceSpec } from 'dasep-common/schema'
import { deriveFromOpenApiDocument } from 'dasep-common/schema'
import { BALANCE_FIXTURE, VOUCHER_FIXTURE, ASSET_CARD_FIXTURE } from './reflect-forms/index.ts'
import type { RfFormFixture } from './reflect-forms/types.ts'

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

/* ──────────────────────────────────────────────────────────── ① 目录种子（人只需要写这一份） */

/** 一份表单的种子 —— 人写「它有哪些能力」，工具名 / 绑定 / 授权条目全部机械展开。 */
interface ViewSeed {
    /** = 旧 `data/reflect.ts` 里的业务 id（旧名不改，`RfBusiness.id` 语义改为 `viewId`） */
    businessId: string
    /** 表单名（★ 有 fixture 时必须与 OpenAPI 的单一 tag 一致，否则左树名与右侧标题对不上） */
    title: string
    /**
     * ★ 本表单支持的**表单能力闸门**（= `ViewDescriptor.capabilities`）。
     *
     * ⚠️ 不含 `list` 的表单**不进树**（§6.9.1）—— 「期末结账」就是这种。
     */
    capabilities: readonly CapabilityKind[]
    /** 工具名里的动作前缀（`${entity}.${capability}`）；缺省用 `businessId` */
    entity?: string
    /** 备了真实契约（mock OpenAPI）的表单 —— 目前只有这两个能渲染出列表页 */
    fixture?: RfFormFixture
    /** 风险刻度（写类动作更醒目；缺省按能力推） */
    risk?: 'low' | 'medium' | 'high'
    /**
     * ★ 该表单的**字段级策略** —— 授权侧的事（谁能改哪个字段、谁看不到哪个字段）。
     *
     * ⚠️ 契约层 `AuthorizationEntry` 没有 `viewId` ⇒ 落地时挂在**该表单 `list` 授权条目**上，
     * 读取方按 `bindings` 反查（见 `dasep-common` 的 `viewAccess()`、文件头「待补」）。
     */
    fieldPolicy?: FieldPolicy
    /** ★ 该表单的**数据范围**（同上，挂 `list` 条目）。缺省按能力取 `DEFAULT_SCOPE` */
    dataScope?: DataScope
}

interface ModuleSeed {
    moduleId: string
    name: string
    description?: string
    views: readonly ViewSeed[]
}

interface SystemSeed {
    connectorId: string
    /** ★ = `adapter_profile` id（厂商产品线） */
    systemCode: string
    /** `'用友 ERP'` */
    systemName: string
    /** ★ 实例显示名（同一系统可有 生产 / 测试 两个实例） */
    instanceName: string
    /** 无模块层的系统（飞书 / 钉钉 / 企业微信）用 `views` 直挂 */
    modules?: readonly ModuleSeed[]
    views?: readonly ViewSeed[]
}

const SYSTEM_SEEDS: readonly SystemSeed[] = [
    {
        connectorId: 'yonyou-prod',
        systemCode: 'yonyou',
        systemName: '用友 ERP',
        instanceName: '用友 ERP（生产）',
        modules: [
            {
                moduleId: 'yonyou-gl',
                name: '总账',
                views: [
                    {
                        businessId: 'yonyou-gl-1',
                        title: '凭证管理',
                        entity: 'voucher',
                        fixture: VOUCHER_FIXTURE,
                        risk: 'high',
                        capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'],
                        // 字段级 + 数据范围（挂 list 条目）：期间只读、备注脱敏、只看本部门及下级
                        fieldPolicy: { readonly: ['period'], masked: { remark: 'secret' } },
                        dataScope: { kind: 'dept', includeSubtree: true },
                    },
                    {
                        businessId: 'yonyou-gl-2',
                        title: '科目余额表',
                        entity: 'subject-balance',
                        fixture: BALANCE_FIXTURE,
                        // ⚠️ 不写 seed.risk：写类能力（update）自动落 risk='high'（OPERATIONS 展开规则），
                        // 使 r5（L4 高危写 approve）命中 → 「可操作但需审核」；list/get 仍为 low 直接放行。
                        // 能力 = 授权可见（按钮出现）× 审批（update → r5 建单挂起 / list·get 放行）。
                        capabilities: ['list', 'get', 'update'],
                        // 服务端注入的内部字段不外露
                        fieldPolicy: { hidden: ['org'] },
                    },
                    {
                        // ★ 演示：结账是 exec 类动作、没有列表页 ⇒ 目录里就没有 list
                        businessId: 'yonyou-gl-3',
                        title: '期末结账',
                        entity: 'period-close',
                        risk: 'high',
                        capabilities: ['export'],
                    },
                ],
            },
            {
                moduleId: 'yonyou-rpt',
                name: '报表',
                views: [
                    // ★ 演示：这两条一条都不授权 ⇒ 整个「报表」模块从树里消失
                    { businessId: 'yonyou-rpt-1', title: '财务报表', entity: 'finance-report', capabilities: ['list', 'get', 'export'] },
                    { businessId: 'yonyou-rpt-2', title: '自定义报表', entity: 'custom-report', capabilities: ['list', 'get', 'create', 'update', 'delete'] },
                ],
            },
            {
                moduleId: 'yonyou-fa',
                name: '固定资产',
                views: [
                    { businessId: 'yonyou-fa-1', title: '资产卡片', entity: 'asset-card', fixture: ASSET_CARD_FIXTURE, capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'yonyou-fa-2', title: '折旧计提', entity: 'depreciation', risk: 'high', capabilities: ['list', 'get'] },
                ],
            },
        ],
    },
    {
        connectorId: 'oa-prod',
        systemCode: 'oa',
        systemName: '泛微 OA',
        instanceName: '泛微 OA（生产）',
        modules: [
            {
                moduleId: 'oa-flow',
                name: '流程审批',
                views: [
                    { businessId: 'oa-flow-1', title: '请假申请', entity: 'leave', capabilities: ['list', 'get', 'create'] },
                    { businessId: 'oa-flow-2', title: '报销申请', entity: 'expense', capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'oa-flow-3', title: '用印申请', entity: 'seal', risk: 'high', capabilities: ['list', 'get', 'create'] },
                ],
            },
            {
                moduleId: 'oa-doc',
                name: '公文管理',
                views: [
                    { businessId: 'oa-doc-1', title: '发文登记', entity: 'dispatch', capabilities: ['list', 'get', 'create', 'update', 'delete'] },
                    { businessId: 'oa-doc-2', title: '收文登记', entity: 'receipt', capabilities: ['list', 'get', 'create', 'update'] },
                ],
            },
        ],
    },
    {
        connectorId: 'feishu-prod',
        systemCode: 'feishu',
        systemName: '飞书',
        instanceName: '飞书（生产）',
        views: [
            { businessId: 'feishu-1', title: '即时消息', entity: 'message', capabilities: ['list', 'get', 'create'] },
            { businessId: 'feishu-2', title: '云文档', entity: 'doc', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
            { businessId: 'feishu-3', title: '视频会议', entity: 'meeting', capabilities: ['list', 'get', 'create'] },
            { businessId: 'feishu-4', title: '多维表格', entity: 'bitable', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export', 'import'] },
        ],
    },
    {
        connectorId: 'dingtalk-prod',
        systemCode: 'dingtalk',
        systemName: '钉钉',
        instanceName: '钉钉（生产）',
        views: [
            { businessId: 'dingtalk-1', title: '考勤打卡', entity: 'attendance', capabilities: ['list', 'get'] },
            { businessId: 'dingtalk-2', title: '审批中心', entity: 'approval', capabilities: ['list', 'get', 'create'] },
            { businessId: 'dingtalk-3', title: '智能人事', entity: 'hr', risk: 'high', capabilities: ['list', 'get', 'export'] },
        ],
    },
    {
        connectorId: 'kingdee-prod',
        systemCode: 'kingdee',
        systemName: '金蝶 ERP',
        instanceName: '金蝶 ERP（生产）',
        modules: [
            {
                moduleId: 'kingdee-fin',
                name: '财务',
                views: [
                    { businessId: 'kingdee-fin-1', title: '总账', entity: 'gl', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
                    { businessId: 'kingdee-fin-2', title: '应收应付', entity: 'ar-ap', capabilities: ['list', 'get', 'export'] },
                ],
            },
            {
                moduleId: 'kingdee-sc',
                name: '供应链',
                views: [
                    { businessId: 'kingdee-sc-1', title: '采购管理', entity: 'purchase', capabilities: ['list', 'get', 'create', 'update'] },
                    { businessId: 'kingdee-sc-2', title: '销售管理', entity: 'sales', risk: 'high', capabilities: ['list', 'get', 'create', 'update', 'delete', 'export'] },
                    { businessId: 'kingdee-sc-3', title: '库存管理', entity: 'inventory', capabilities: ['list', 'get', 'export', 'import'] },
                ],
            },
        ],
    },
    {
        connectorId: 'wecom-prod',
        systemCode: 'wecom',
        systemName: '企业微信',
        instanceName: '企业微信（生产）',
        views: [
            // ★ 演示：连接器级 deny ⇒ 整个系统不进树（这几条注定看不见）
            { businessId: 'wecom-1', title: '客户联系', entity: 'customer', capabilities: ['list', 'get'] },
            { businessId: 'wecom-2', title: '日程会议', entity: 'schedule', capabilities: ['list', 'get', 'create'] },
            { businessId: 'wecom-3', title: '应用管理', entity: 'app', capabilities: ['list', 'get', 'update'] },
        ],
    },
]

/* ──────────────────────────────────────────────────────────── ② 目录：连接器 / 表单 / 操作 */

/** 摊平后的表单种子（加了归属）。 */
export interface FlatView extends ViewSeed {
    connectorId: string
    moduleId?: string
}

const FLAT_VIEWS: readonly FlatView[] = SYSTEM_SEEDS.flatMap((seed) => [
    ...(seed.modules ?? []).flatMap((mod) =>
        mod.views.map((view): FlatView => ({ ...view, connectorId: seed.connectorId, moduleId: mod.moduleId })),
    ),
    ...(seed.views ?? []).map((view): FlatView => ({ ...view, connectorId: seed.connectorId })),
])

const SEED_BY_BUSINESS = new Map(FLAT_VIEWS.map((view) => [view.businessId, view]))

/**
 * 业务 id → 连接器 id（审核卡标题 / 策略匹配要用）。
 */
export function connectorOfBusiness(businessId: string): string | undefined {
    return SEED_BY_BUSINESS.get(businessId)?.connectorId
}

/**
 * 业务 id → 摊平后的表单种子（含 `connectorId` / `moduleId` / `entity`）。
 *
 * 「引用提问 / 引用回复」的 `<quote data>` 结构化定位从这里取：业务系统 code = `connectorId`、
 * 模块 code = `moduleId`、表单 code = `entity ?? businessId` —— 与权限目录 / 工具名三段同源，
 * 接云端时换成连接器目录查询即可。
 */
export function viewOfBusiness(businessId: string): FlatView | undefined {
    return SEED_BY_BUSINESS.get(businessId)
}

/** 业务 id → 编译好的 `ResourceSpec`（每个业务**只编译一次**，供 `viewId` / `SPECS` 共用）。 */
const SPEC_BY_BUSINESS = new Map<string, ResourceSpec>()
for (const seed of FLAT_VIEWS) {
    if (seed.fixture === undefined) continue
    const spec = deriveFromOpenApiDocument(seed.fixture.openapi, { serverId: seed.businessId })[0]
    if (spec !== undefined) SPEC_BY_BUSINESS.set(seed.businessId, spec)
}

/**
 * ★ **表单契约目录** —— `ResourceSpec[]`（§6.9.2 表格第一行「契约声明」那一侧）。
 *
 * 有真实契约的表单才有条目（凭证管理 / 科目余额表），由 mock OpenAPI **机械推导**。
 * **执行层只吃它**，不碰 openapi、也不自己调编译器 —— 接云端时这里换成一次 `fetch`，
 * 与 `BUSINESS_ASSETS` 一样是「喂给执行层的数据」。
 */
export const BUSINESS_SPECS: readonly ResourceSpec[] = FLAT_VIEWS.flatMap((seed) => {
    const spec = SPEC_BY_BUSINESS.get(seed.businessId)
    return spec === undefined ? [] : [spec]
})

/** `viewId` → 该表单的 `ResourceSpec`（右侧渲染用）。 */
export function specOfViewId(viewId: string | undefined): ResourceSpec | undefined {
    if (viewId === undefined) return undefined
    return BUSINESS_SPECS.find((spec) => spec.id === viewId)
}

/**
 * ★ `viewId` 的口径（两种，取决于这份表单有没有真实契约）：
 *
 * - **有 fixture**（凭证管理 / 科目余额表）⇒ **`ResourceSpec.id`**，由 mock OpenAPI **机械推出**
 *   （形如 `openapi:yonyou-gl-1_vouchers`）——「目录是 `ResourceSpec` 的投影」的落点，
 *   **绝不手写**（手写必与编译器产物漂移）。
 * - **没有 fixture** ⇒ `mcp:<businessId>`（尚无契约，留占位）。
 */
function viewIdOfSeed(seed: FlatView): string | undefined {
    if (seed.fixture === undefined) return `mcp:${seed.businessId}`
    return SPEC_BY_BUSINESS.get(seed.businessId)?.id
}

/** 业务 id → `viewId`。 */
export function viewIdOf(businessId: string): string | undefined {
    const seed = SEED_BY_BUSINESS.get(businessId)
    return seed === undefined ? undefined : viewIdOfSeed(seed)
}

const BUSINESS_BY_VIEW_ID = new Map<string, string>()
for (const seed of FLAT_VIEWS) {
    const id = viewIdOfSeed(seed)
    if (id !== undefined) BUSINESS_BY_VIEW_ID.set(id, seed.businessId)
}

/** `viewId` → 业务 id（`reflect-forms` 用它把树叶子接回 fixture）。 */
export function businessOfViewId(viewId: string): string | undefined {
    return BUSINESS_BY_VIEW_ID.get(viewId)
}

/**
 * 连接器 id → 产品线显示名（`'用友 ERP'` / `'泛微 OA'`）—— 引用卡抬头的中间那一段。
 *
/**
 * 连接器的**展示名** —— 与左树完全同源：就是 `instanceName`（「用友 ERP（生产）」），
 * 不另起名。名字本身是动态的（目录数据给什么显示什么），这里只做 id → 名字的反查。
 */
export function connectorDisplayNameOf(connectorId: string | undefined): string | undefined {
    if (connectorId === undefined) return undefined
    return SYSTEM_SEEDS.find((seed) => seed.connectorId === connectorId)?.instanceName
}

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

/* ──────────────────────────────────────────────────────────── ③ 当前用户授权（mock） */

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

/* ──────────────────────────────────────────────────────────── ④ 审批判定目录反查（gate 用） */

/**
 * ★ 审批判定目录反查（`ApprovalCatalogLookup`）—— gate 的 `decideApproval(policy, subject, args, catalog)`
 * 用它反查 L4 的 `verb` / `risk`（判定器不碰 IO，由模块喂数据）。
 *
 * 与桌面旧 `data/table-query.ts#CATALOG` 同逻辑：按 `toolId` 查 `BUSINESS_OPERATIONS`，
 * 返回 `connectorId` / `action`（= `toolId` 去 `${connectorId}.` 前缀，如
 * `yonyou-prod.voucher.export` → `voucher.export`）/ `verb` / `risk`。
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

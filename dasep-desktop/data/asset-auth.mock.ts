/**
 * 资产授权白名单 mock（skill + connector，本期）。
 *
 * ## 为什么有这份 mock
 *
 * 云端 `GET /api/v1/authorization/assets` 与 `/approval/policy` 尚未实现。在云接通前，
 * 闸门（DSH `tools/pre-execute` → `applyApprovalGate`）需要一份**本地可装配**的快照来验证
 * 「已连云态下：只有白名单 granted 的 skill/connector 能被模型调用，pending/denied 被拦」。
 *
 * ## 与真云的关系
 *
 * - 这份文件只在**已连云语义**下被 `host/dasep-skill-guard.ts` 引用；未连云时闸门直接
 *   返回 null（业务门关闭，维持单机现状）。
 * - 字段形态与 `AuthorizedAssetsDto` / `ApprovalPolicyDto` 同构——云接通后把这里换成
 *   读公告板（`~/.dasep/storage/asset-auth.json`）即可，**不改闸门判定代码**。
 * - prompt 本期不接审核，故 assets 里不放 prompt 条目，也不导出 promptsApprovalExempt。
 *
 * ## 用户级免审开关
 *
 * `skillsApprovalExempt` / `connectorsApprovalExempt` 是**自装时**要不要建审核单的总开关，
 * 由安装 RPC（`dasep-skill-installer` / `dasep-connector-market`）读取；闸门本身不看它。
 * mock 里故意给一真一假，便于同时演示「免审直接用」与「需审建 pending」两条分支。
 */
import type {
    ApprovalPolicyDto,
    AuthorizationEntry,
} from '@dasep-ai/common'

/** 当前用户/租户（与云 scope 同形；未连云时闸门不读这一块）。 */
export const MOCK_SCOPE = {
    merchantId: 'mock-merchant',
    departmentId: 'mock-dept',
    userId: 'mock-user',
} as const

/**
 * 用户级免审开关（缺省/false=需审核，true=免审直接用）。
 * - skill：需审核（演示自装建 pending 单）；
 * - connector：免审核（演示自装直接 granted、/ 与市场直接出）。
 */
export const MOCK_APPROVAL_EXEMPT = {
    skillsApprovalExempt: false,
    connectorsApprovalExempt: true,
} as const

/**
 * 白名单条目（AuthorizationEntry）。
 *
 * installState 语义：
 * - `granted`：已授权，可被模型调用、进 `/`、市场正常显示；
 * - `pending`：用户自装待审核，闸门拦（unauthorized）、不进 `/`、市场置「待审核」；
 * - `revoked`/`rejected`：已收回 / 被驳回，闸门 deny。
 */
export const MOCK_AUTH_ASSETS: readonly AuthorizationEntry[] = [
    // ── skill ──────────────────────────────────────────────────────────
    {
        assetId: 'skill/dasep-quickstart',
        kind: 'skill',
        name: 'dasep-quickstart',
        installState: 'granted',
        effect: 'allow',
        grantedAt: '2026-10-20T08:00:00.000Z',
    },
    {
        assetId: 'skill/my-uploaded-skill',
        kind: 'skill',
        name: 'my-uploaded-skill',
        installState: 'pending',
        effect: 'allow',
    },
    {
        assetId: 'skill/revoked-skill',
        kind: 'skill',
        name: 'revoked-skill',
        installState: 'revoked',
        effect: 'deny',
    },
    // ── connector（operation 白名单在 operations 里另给）───────────────
    {
        assetId: 'connector/mcp-memory',
        kind: 'connector',
        name: 'mcp-memory',
        installState: 'granted',
        effect: 'allow',
    },
    {
        assetId: 'connector/pending-connector',
        kind: 'connector',
        name: 'pending-connector',
        installState: 'pending',
        effect: 'allow',
    },
] as const

/**
 * 连接器目录（闸门把 `connectorId.action` 归一成 subject 用）。
 * 与 assets 里的 connector 条目对应；未列出的 connectorId = 未授权。
 */
export const MOCK_CONNECTORS = [
    { connectorId: 'mcp-memory' },
    { connectorId: 'pending-connector' },
] as const

/**
 * 审批策略。本期只做「授权过滤」，不做「每次使用要人批」：
 * - rules 为空、defaultAction='pass' ⇒ 已授权的 skill/connector 直接放行，不建单；
 * - 未授权的条目由授权层（assets）在 `decideToolExecution` 里判 unauthorized/deny。
 *
 * 将来要「某连接器每次导出都要人批」时，再往 rules 里加 approve 规则，不动这里的默认。
 */
export const MOCK_APPROVAL_POLICY: ApprovalPolicyDto = {
    ...MOCK_SCOPE,
    revision: 'mock-rev-1',
    policyRevision: 'mock-policy-1',
    fetchedAt: '2026-10-27T00:00:00.000Z',
    rules: [],
    defaultAction: 'pass',
} as const

/**
 * 供 `applyApprovalGate` 消费的完整快照（ApprovalGateSnapshot 同形）。
 * operations 本期留空——operation 级授权属模块插件业务，不在本资产范围。
 */
export const MOCK_ASSET_AUTH_SNAPSHOT = {
    approvalPolicy: MOCK_APPROVAL_POLICY,
    scope: MOCK_SCOPE,
    operations: [],
    connectors: MOCK_CONNECTORS,
    assets: MOCK_AUTH_ASSETS,
} as const

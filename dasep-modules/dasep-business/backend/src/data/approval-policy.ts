/**
 * 审批策略（`ApprovalPolicyDto`）+ 策略版本戳 —— 业务审批判定真源。
 *
 * ★ 本文件落位 `dasep-business/data/`（mock 真源，接云端后整目录删除）；桌面副本由桌面侧删除。
 * 与同目录 `business-catalog.ts`（判定真源）同源同版：`revision` 必须与
 * `BUSINESS_ASSETS_REVISION` 一致（改动两侧同步）。
 *
 * 形状**严格按 `dasep-common` 的 `permission-approval/` 契约**写（§6.4 / §6.6）：
 * - `rules` 云端已按 §3.14(b)「更严者胜」收敛过，客户端**只做短路匹配**
 *   （自上而下、命中即停）——本文件就是判定器的输入，不做层级裁决；
 * - `ApprovalMatch` 一层一个字段组（L1 资产 → L2 动作 → L3 参数 → L4 风险默认），
 *   字段组为空视作「任意」；
 * - `defaultAction` **不含 `approve`**（默认不该「全都要批」），安全由 L4 平台默认
 *   （写类 / 高危导出 ⇒ `approve`）兜底，绝不「全 pass」。
 *
 * ## 规则设计口径（对齐 §6.7.2 判定样例 + 现有目录）
 *
 * 匹配键的物理形态（与 `business-catalog.ts` 的工具名规则一致）：
 * - L1 资产：`{ kind: 'connector', id: 'kingdee-prod' }` 匹配 `operation.toolId`
 *   以 `${id}.` 开头的动作；`{ kind: 'skill', id }` 匹配 `subject.kind === 'skill'`；
 *   `{ kind: 'prompt', id }` 匹配 `subject.kind === 'prompt-pack'`。
 * - L2 动作：`action` 匹配 operation 的 **action 段**（`toolId` 去掉 `${connectorId}.` 前缀，
 *   如 `yonyou-prod.voucher.export` → `voucher.export`）。
 * - L3 参数：同 L2 + `params` 操作符后缀式（`rows|gte: 10000`）全部满足才命中。
 * - L4 风险默认：`verb` / `risk` 由目录反查（`BUSINESS_OPERATIONS` 的 `verb` / `risk`，
 *   经 `BUSINESS_CATALOG` 反查），字段组省略 = 任意。
 *
 * 规则顺序 = 短路顺序：**更严 / 更具体放前面**（L1→L4，同层内先 block 后 approve）。
 *
 * ⚠️ 本期接缝说明：`r7`（技能）与 `r8`（提示词包）的**类型已进策略**，但物理接缝不同 ——
 * 技能激活是 `skill` 工具调用（`tools/pre-execute` 天然拦截，本期就接）；提示词包是
 * **注入式**（不经工具瀑布，P0 实测结论），其 HITL 拦截点本期**未接**，仅类型占位。
 */

import type { ApprovalPolicyDto, ApprovalRule, ApproverSpec, RevisionStamp } from '@dasep-ai/common'
import { BUSINESS_ASSETS_REVISION as ASSETS_REVISION } from './business-catalog.ts'

/** 审批策略版本戳：`revision` 与授权清单**同源**（§6.1，改了「要不要批」只动 `policyRevision`）。 */
export const POLICY_REVISION = {
    revision: ASSETS_REVISION,
    policyRevision: 'policy-rev-2026-10-17-01',
    fetchedAt: '2026-10-17T08:00:00.000Z',
} as const satisfies RevisionStamp

/** 财务经理审核人（写类 / 导出 / 连接器级共用）。 */
const FINANCE_MANAGER: ApproverSpec = {
    resolve: 'role:finance-manager',
    fallback: 'tenant-approver',
    escalate: { after: '2h', to: 'role:finance-director' },
    timeout: '24h',
    onTimeout: 'reject',
}

/** 管理员审核人（技能 / 提示词包）。 */
const ADMIN: ApproverSpec = {
    resolve: 'role:admin',
    fallback: 'tenant-approver',
    timeout: '12h',
    onTimeout: 'reject',
}

/**
 * 本人确认（#13）：不建单，同轮问发起人一次。
 *
 * `resolve: 'user:self'` 是**约定值**（`dasep-common#self-confirm.ts` 的 `SELF_CONFIRM_APPROVER`）：
 * 闸门看到它就换成「弹一次确认」，不再走跨用户审批单。
 * 删改即使配置成 self 也会被强制回落到审批单。
 */
const SELF: ApproverSpec = {
    resolve: 'user:self',
    timeout: '10m',
    onTimeout: 'reject',
}

/** ★ 当前用户生效的审批规则集（短路匹配输入，顺序即匹配顺序）。 */
export const APPROVAL_POLICY = {
    merchantId: 'merchant-demo',
    departmentId: 'dept-finance',
    departmentPath: ['dept-hq', 'dept-finance'],
    userId: 'user-chenwei',
    userName: '陈伟',
    roles: ['finance-operator'],
    teamIds: ['team-finance'],
    revision: ASSETS_REVISION,
    policyRevision: 'policy-rev-2026-10-17-01',
    fetchedAt: '2026-10-17T08:00:00.000Z',
    rules: [
        // ── L1 资产级（最具体：连接器 / 技能 / 提示词包）─────────────────────────────
        {
            ruleId: 'r1-kingdee-connector-approve',
            level: 'tenant',
            match: { layer: 'L1', asset: { kind: 'connector', id: 'kingdee-prod' } },
            action: 'approve',
            reason: '金蝶 ERP（生产）已启用连接器级人工审核，其下所有操作需审批',
            displayReason: {
                zh: '金蝶 ERP（生产）已启用连接器级人工审核',
                en: 'Kingdee ERP (prod) requires human approval for all operations',
            },
            approver: FINANCE_MANAGER,
        },
        {
            ruleId: 'r7-skill-finance-voucher-approve',
            level: 'tenant',
            match: { layer: 'L1', asset: { kind: 'skill', id: 'finance-voucher-skill' } },
            action: 'approve',
            reason: '「财务凭证处理」技能激活需人工审核（技能审核 = 门槛式）',
            displayReason: {
                zh: '该技能激活需人工审核',
                en: 'Activating this skill requires human approval',
            },
            approver: ADMIN,
        },
        {
            // ⚠️ 提示词包 = 注入式（P0 实测）：类型占位，物理接缝本期未接
            ruleId: 'r8-prompt-period-close-approve',
            level: 'tenant',
            match: { layer: 'L1', asset: { kind: 'prompt', id: 'finance-period-close' } },
            action: 'approve',
            reason: '「期末结账」提示词包注入需人工审核（拦截点本期未接，类型占位）',
            displayReason: {
                zh: '该提示词包注入需人工审核',
                en: 'Injecting this prompt pack requires human approval',
            },
            approver: ADMIN,
        },

        // ── L2 动作级（先 block 后 approve：凭证删除直接拒、凭证导出要批）────────────
        {
            ruleId: 'r2-voucher-delete-block',
            level: 'tenant',
            mandatory: true,
            match: { layer: 'L2', action: 'voucher.delete' },
            action: 'block',
            reason: '凭证删除属高风险破坏性操作，不允许直接执行，需走线下流程',
            displayReason: {
                zh: '凭证删除不允许直接执行',
                en: 'Deleting vouchers is blocked; handle via offline process',
            },
        },
        {
            ruleId: 'r3-voucher-export-approve',
            level: 'tenant',
            match: { layer: 'L2', action: 'voucher.export' },
            action: 'approve',
            reason: '凭证导出需人工审核（财务数据外发）',
            displayReason: {
                zh: '凭证导出需人工审核',
                en: 'Exporting vouchers requires human approval',
            },
            approver: FINANCE_MANAGER,
        },

        // ── L3 参数级（同 action 不同参数不同命运：小行数放行，超阈值要批）─────────────
        {
            // ⚠️ 目录侧 subject-balance 的 export 能力已移除（「不可下载」= 无授权 → 闸门直接拒绝），
            // 本规则暂不命中；保留为策略位 —— 若日后恢复导出能力，>1 万行自动回到「需审核」。
            ruleId: 'r4-subject-balance-large-export-approve',
            level: 'tenant',
            match: {
                layer: 'L3',
                action: 'subject-balance.export',
                params: { 'rows|gte': 10000 },
            },
            action: 'approve',
            reason: '科目余额导出超过 1 万行需人工审核（大额数据外发）',
            displayReason: {
                zh: '导出超过 1 万行需人工审核',
                en: 'Exports over 10,000 rows require human approval',
            },
            approver: FINANCE_MANAGER,
        },

        // ── L4 风险默认（平台硬约束，兜底一切写类 / 高危导出，不命中的只读放行）───────
        {
            ruleId: 'r5-high-risk-write-approve',
            level: 'platform',
            mandatory: true,
            match: { layer: 'L4', verb: ['create', 'update', 'delete'], risk: ['high'] },
            action: 'approve',
            reason: '高风险写操作需人工审核（新建 / 编辑 / 删除 / 导入）',
            displayReason: {
                zh: '高风险写操作需人工审核',
                en: 'High-risk write operations require human approval',
            },
            approver: FINANCE_MANAGER,
        },
        {
            // ★ 2026-11-19 用户口径：「低频低风险的新增」不必拉跨用户审批，同轮本人确认一次即可。
            //   位置必须在 r9（一律写类 approve）之前，否则被 r9 吞掉永远轮不到。
            //   删除 / 修改不在本条覆盖（`selfConfirmOf` 也会强制回落审批单）。
            ruleId: 'r10-create-self-confirm',
            level: 'platform',
            match: { layer: 'L4', verb: ['create'], risk: ['low', 'medium'] },
            action: 'approve',
            reason: '低风险新增只需发起人本人确认一次（不建跨用户审批单）',
            displayReason: {
                zh: '本次新增需要你确认一次（仅本次）',
                en: 'This create needs your confirmation once',
            },
            approver: SELF,
        },
        {
            // ★ 2026-11-19 用户口径：「删除 / 修改一律 approve」——不看风险等级。
            //   r5 只圈了 risk=high；medium 的 update（本地目录的常态）会漏到 defaultAction=pass。
            //   放在 r5 / r10 之后：high 先命中 r5（审核人与文案更具体），
            //   低风险新增先命中 r10（本人确认），其余写类落到这条。
            ruleId: 'r9-any-write-approve',
            level: 'platform',
            match: { layer: 'L4', verb: ['create', 'update', 'delete'] },
            action: 'approve',
            reason: '写操作（新增 / 修改 / 删除）需人工审核后才能执行',
            displayReason: {
                zh: '写操作需要人工审核',
                en: 'Write operations require human approval',
            },
            approver: FINANCE_MANAGER,
        },
        {
            ruleId: 'r6-high-risk-export-approve',
            level: 'platform',
            mandatory: true,
            match: { layer: 'L4', verb: ['export'], risk: ['high'] },
            action: 'approve',
            reason: '高风险数据导出需人工审核',
            displayReason: {
                zh: '高风险数据导出需人工审核',
                en: 'High-risk data exports require human approval',
            },
            approver: FINANCE_MANAGER,
        },
    ] as const satisfies readonly ApprovalRule[],
    /**
     * 未命中任何规则时的默认动作。
     * `'pass'` 安全成立的前提：写类 / 高危导出已被 L4 平台默认（r5 / r6）兜底，
     * 未命中 = 只读 / 低风险动作 —— 放行不建单。策略缺失时的降级链见 §6.6。
     */
    defaultAction: 'pass',
    /** 通知渠道：本期本地只实现 `desktop`（注册式回答器，§1.8）。 */
    notify: { channels: ['desktop'], remindAfter: '2h' },
} as const satisfies ApprovalPolicyDto

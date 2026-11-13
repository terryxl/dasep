/**
 * 业务审核单契约（§6.5）：被审对象 `ApprovalSubject` + 审核单 `ApprovalTask`。
 *
 * ## ⚠️ `ApprovalTask` 与 `ApprovalAskView` 是两个东西，**别合并**
 *
 * | | `ApprovalAskView`（`types/approval-store.ts`） | `ApprovalTask`（本文件） |
 * |---|---|---|
 * | 场景 | **回合内**授权条（系统权限 / 沙箱提权） | **跨天**业务审核单 |
 * | 存储 | **内存** pending | **落盘**（DSH 侧 sqlite） |
 * | 生命周期 | `120s` 超时即蒸发 | 活到批完 / 过期 / 对账 |
 * | 一次性 | 否（`turn` 档本回合同格可记忆） | ★ `consumedAt` **一次性**（防重放） |
 *
 * ⇒ **共用 UI 与 respond RPC**（§3.3 结论），但**模型不合并** ——
 * 前者随进程消失，后者**必须活得比进程久**（跨天是硬需求，不能依赖内存）。
 *
 * ## ⚠️ 本模型里「**没有**」的两样（§6.5.2）
 *
 * `dataScope`、`effect` **不在** `ApprovalTask` 上 —— 那是**授权**的字段
 * （`AuthorizationEntry`）。审核单只说「这次要人批」，**不重复声明数据范围**，
 * 否则同一件事有两个真源、必然漂移（L-7：授权 ≠ 审核）。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.5。
 */

import type { ApprovalMatchLayer, ApproverSpec } from './approval-policy.types.ts'
import type { RiskLevel } from './asset-catalog.types.ts'

/**
 * 被审对象 —— 「审什么」（§6.5.1）。
 *
 * ## ★ 关键：`kind` 只是**语义归类**，不是不同接缝
 *
 * 三类被审对象（工具调用 / 技能调用 / 连接器操作）**物理上全部落在同一个
 * `tools/pre-execute`** —— 因为**技能激活本身就是一个工具调用**
 * （内核 `skill` 工具的 `name === 'skill'`），它天然进同一个闸门，
 * **不需要第二个接缝**。`kind` 的作用只剩两个：
 * **策略表里写规则**、**审核卡上写标题**。
 *
 * | 被审对象 | 管道里的物理形态 | 策略匹配键 |
 * |---|---|---|
 * | 本地系统工具（写文件 / 执行命令） | tool call `write` / `pwsh` / … | **系统权限矩阵**（`permission-matrix.json`，**不属本模型**） |
 * | **业务操作（MCP action）** | tool call `yonyou-erp-prod.order.export` | `{ kind:'operation', toolId }` |
 * | **技能** | tool call **`skill`**，技能名在 `args.name` | `{ kind:'skill', skillId }` |
 * | **连接器实例** | 其下任意 action 的 tool call | `{ kind:'connector', connectorId }` |
 *
 * ⚠️ **模块不设此键**：模块不落授权（§6.2），其下动作一律按 `{ kind:'operation' }` 判。
 * ⚠️ **O2 的「装 / 启用」形态不在此模型内**：那属于**管理面审批流**（`dasep-rbac` 的
 * `grant()` 前置），只在管理面跑、不在对话内。本模型只承载 O2 的「**每次用**」形态 ——
 * 而它**自动**就是 O1。
 */
export type ApprovalSubject =
    | { kind: 'operation'; toolId: string } // 业务系统 MCP 的一次动作（主战场）
    | { kind: 'skill'; skillId: string } // 技能激活
    | { kind: 'connector'; connectorId: string; action?: string } // 连接器实例 / 其下某个动作
    | { kind: 'prompt-pack'; packId: string } // 提示词包注入
    | { kind: 'agent-reply'; turnId: string } // 模型对外产出（二期）
    | { kind: 'policy-change'; target: string } // 策略 / 授权变更（管理面）

/** 被审对象的语义类别（`ApprovalSubject.kind` 的取值集）。 */
export type ApprovalSubjectKind = ApprovalSubject['kind']

/**
 * 审核单状态机。
 *
 * ★ `expired` 是**本地就能产生的终态**（依 `expiresAt` 判定，**不需要等云裁决**）——
 * 这让「C 段」（拿到结果之后）在云未接入时也能完整跑通。
 */
export type ApprovalTaskStatus = 'pending' | 'approved' | 'rejected' | 'transferred' | 'expired'

/** 裁决记录。 */
export interface ApprovalDecision {
    /** 审核人 userId */
    by: string
    /** 裁决时刻（ISO 8601） */
    at: string
    outcome: 'approved' | 'rejected'
    /** 审核意见 */
    comment?: string
    /**
     * ★ 裁决来源：本期恒 `'local'`，接云后为 `'cloud'` / `'im'` / `'oa'` —— **不改表**（§6.7.1）。
     * 抽在 `decision` 内 + `ApprovalTask.decisionSource` 各存一份：后者用于索引。
     */
    source: string
}

/**
 * 命中的规则摘要 —— 回答审核卡上的「**为什么问我**」。
 *
 * ⚠️ 只带 `ruleId` / `reason`，**不带规则全文**：客户端不持有授权规则集（§3.2 G3），
 * 审批规则虽下发，但审核单上不需要重复一份（送审的是「单据」，不是「规则」）。
 */
export interface MatchedRuleRef {
    layer: ApprovalMatchLayer
    ruleId: string
    reason: string
}

/** 审核单的业务展示块（`business-approval.zh.md` §3.3 原文，字段名不变）。 */
export interface ApprovalTaskBusiness {
    /** 业务实体类型：`'order'` / `'customer'` / `'invoice'` */
    type: string
    /** 单据号（如 `SO-20261015-001`） */
    id?: string
    /** 单据标题（人可读） */
    title?: string
    /**
     * 所属业务系统（`dasep_business_system.id`）—— 审批清单按系统过滤用。
     *
     * 从被拦工具的 `table` 坐标（`<connectorId>.<entity>`）反查得到；反查不到时缺省
     * （本地模式不建单，此字段主要服务 SaaS 多系统场景）。
     */
    systemId?: string
    /** 所属业务系统显示名（快照当时的 `name`，避免系统改名后历史单据失真）。 */
    systemName?: string
}

/**
 * 业务审核单。★ **跨天落盘 + 幂等 + 一次性消费**。
 *
 * 这是「模型调用期间中断 → 挂起 → 人工审核 → 跨多天恢复」的**承载物**：
 * 闸门判定为 `approve` 时建单，回合**正常结束**（不占内存、不阻塞）；
 * 批完后 `resume` 会话 + 注入消息让模型**重发**，闸门凭 `consumedAt` 短路放行。
 */
export interface ApprovalTask {
    /* ── ① 身份与隔离（§3.14(d)：跨租户永不可见；本地模式 `tenantId = 'local'`）────── */
    taskId: string
    /** ★ 人读单号（`AP-YYYYMMDD-####`，进程内当日递增；唯一键仍是 `taskId`，单号不做跨进程唯一承诺） */
    ticketCode: string
    /** 租户（商户）id；★ 本地模式 = `'local'`（§6.7.1 云占位字段）；真实运行时取 `snap.scope.merchantId` */
    tenantId: string
    /** 发起人用户 id（审核卡「谁发起的」；真实运行时取 `snap.scope.userId`，无登录态 = 空串兜底） */
    userId?: string
    /** 发起人部门 id（审核卡「哪个部门」；真实运行时取 `snap.scope.departmentId`，无登录态 = 空串兜底） */
    departmentId?: string
    /** ★ 审什么（见 `ApprovalSubject`） */
    subject: ApprovalSubject
    /** 命中的规则摘要（「为什么问我」）；未命中任何规则时为 `undefined` */
    matchedRule?: MatchedRuleRef

    /* ── ② 与回合内 pending 对齐（`ApprovalAskView` 的字段全部保留，UI 只读一个类型）── */
    /** 会话 id（跨天恢复要能定位「回到哪个会话」） */
    sessionId: string
    /** 回合 id（★ 跨天恢复要能定位「停在哪」） */
    turnId?: string
    /** ★ 锚定 ToolCard（callId 透传已落地） */
    callId?: string
    /** 被拦的**物理**工具名（vendor 注册名：`yonyou-erp-prod.order.export` / `skill` / `write`） */
    toolName: string
    /** 发起时刻（epoch ms） */
    askedAt: number

    /* ── ③ 业务展示（§3.3 原文，字段名不变）───────────────────────────────────── */
    /** `'operation.invoke'` / `'connector.export'` / `'skill.activate'` / … */
    taskKind: string
    business?: ApprovalTaskBusiness
    amount?: { value: number; currency: string }
    risk: RiskLevel
    /** 入参摘要（**脱敏后**；敏感参数按 L4 处理）—— 只给审核卡展示，**不可用于重放** */
    argsSummary?: string
    /**
     * ★ 原始入参（**完整、未截断**）—— 审核通过后**自动执行**被拦动作的唯一依据。
     *
     * 为什么不复用 `argsSummary`：它按 `DEFAULT_ARGS_SUMMARY_LIMIT` 截断（500 字），
     * 截断后的 JSON 解析不出来；而重放要求逐字还原入参。
     *
     * ⚠️ 与 `argsSummary` 的脱敏口径**故意相反**：本字段是执行依据，脱敏就执行不了。
     * 故调用方只应对「可安全重放」的动作提供它（入参含凭据类字段时不要提供，
     * 执行侧会退化成「需人工在原系统执行」，见 `host/dasep-approval-runner.ts`）。
     */
    args?: unknown
    /** 变更前后差异（修改类） */
    diff?: { before: string; after: string }
    /** 预览（导出类：前 N 行 / 文件摘要） */
    preview?: { label: string; content: string; truncated: boolean }

    /* ── ④ ★ 跨天 + 幂等 + 裁决（本模型新增的部分）──────────────────────────── */
    status: ApprovalTaskStatus
    /**
     * ★ 乐观锁版本号（落库列 `revision`；每次状态推进 / 消费 `+1`）。
     *
     * `IApprovalTaskStore.updateStatus(taskId, patch, expectedRevision)` 的第三个参数
     * 就是它 —— **审批中心必须先 `get()` 拿到当前值再裁决**，否则恒返回 `false`
     * （并发裁决只胜一次）。
     *
     * 2026-10-17 补：此前该列只存在于表结构、没在领域对象上透出 ⇒ 调用方拿不到
     * `expectedRevision`，`updateStatus` 实际上**无法被正确调用**（审批通过动作死路）。
     */
    revision: number
    /**
     * 解析后的审核人（`ApproverSpec` 求值结果）。
     * ⚠️ **`resolved` 为空数组 ⇒ 未配置审核人 ⇒ fail-closed + 高优提示管理员**
     * （不能静默放行，也不能挂死）。
     */
    approver?: { resolved: readonly string[]; spec: ApproverSpec }
    /** 裁决记录（`status` 为 `approved` / `rejected` 时存在） */
    decision?: ApprovalDecision
    /**
     * ★ 幂等键：`hash(subject + 参数摘要 + sessionId + turnId)` —— **一单一次**，
     * 防重复弹 / 重复计票。闸门据此判「这次调用是否已经建过单」。
     */
    idempotencyKey: string
    /**
     * ★ **绝对**过期时刻（ISO 8601）。
     *
     * ⚠️ **绝不存「剩余多少小时」** —— 跨天重启后相对时间已无意义（§3.13）。
     * 到期由启动对账 / 惰性判定置为 `expired`（本地即可产生，不需要云端参与）。
     */
    expiresAt: string
    /**
     * ★ **一次性消费**：批完（且恢复流程已放行过）写此字段。
     * 闸门据此判「是否已放行过」⇒ **防重放**（同一单不会被连续放行两次）。
     */
    consumedAt?: string
    /** ★ 决策来源（同 `decision.source`，**抽到顶层便于索引**；本期 `'local'`） */
    decisionSource?: string
}

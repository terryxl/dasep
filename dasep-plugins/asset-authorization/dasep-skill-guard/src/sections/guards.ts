/**
 * 三档权限拦截（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * ## 本插件在权限体系里的位置
 *
 * 系统权限是**一条轴**（这台机器能做什么），判定点在 **DSH 进程**的
 * `tools/pre-execute` 瀑布。本文件是这条轴的**策略闸门**：
 *
 *   档位（UI 权限按钮）→ `dasep/sandbox/setMode` RPC → `sandbox-mode-store` 内存镜像
 *     → 本插件每次工具调用前读档 + 读矩阵 → allow / deny / ask
 *       → 围栏（`fs-sandbox` / `pwsh-sandbox`）负责**路径边界**，本层不重复判（防空弹窗）
 *
 * 业务权限（rbac / entitlement / approval / guardrail）是**另一条轴**，见
 * `docs/dasep/permission-model.zh.md` §7；将来与本层在同一个决策出口合流
 * （「N 个决策源 → 1 个决策 → 1 个审批」），本文件的 `decideToolCall` 就是那个出口的雏形。
 *
 * ## 决策来源：`config/permission-matrix.json`（唯一真源）
 *
 * 拦截**不再硬编码工具名**。每次调用都走 `dasep-common` 的判定引擎：
 * `decideToolCall(matrix, { name, args, mode })` → `{ decision, source, ... }`，
 * 决策词表 `allow` / `ask` / `deny` / `hide` / `sandbox`（`tools.<分组>` →
 * `commands.<命令类>` → `paths.protected` 依次 meet 合并，最严者胜）。
 *
 * 矩阵按 **mtime 缓存**读取（`~/.dasep/config/permission-matrix.json`，经 `getConfigRoot()`）：
 * 用户手改矩阵**立即生效**，不用重启 DSH；文件不可用则降级到内置兜底表（只读档仍会拦写/命令），
 * **绝不抛异常**——拦截器抛异常会让工具调用失败、模型反复重试（2026-10-13 线上事故根因）。
 *
 * ## ⭐ 业务工具不进矩阵（2026-10-17 用户纠正）
 *
 * 业务表工具（`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` /
 * `dasep_table_delete`，判据 `dasep-common` 的 `isBusinessTableTool`）**不属于本地沙箱**：
 * 「能不能查这张表 / 能不能改这一行」是**业务授权 + 审批**问题，真源在云端 RBAC + 审批策略
 * （本地 mock 走同一信封），**不能**写进 `config/permission-matrix.json` 的 `toolGroups`
 * ——否则沙箱档位（尤其只读档的 `hide`）就成了业务决策的第二真源。
 *
 * 因此本文件对它们**直接跳过矩阵判定**，只走业务审批门（{@link applyApprovalGate}）：
 * 工具名是平台级通用名，真实 toolId 在工具内部按 `table` 入参算（`${system}.${form}.${capability}`），
 * 那里再用 `decideToolExecution` 判 `unauthorized / approve / pass`。
 * 沙箱档位对业务工具**不参评**；「导出落盘」这种本地写盘动作若要受档位约束，
 * 由导出实现自己检查档位，不靠矩阵列工具名。
 *
 * ## 三档行为（v1，2026-10-13）
 *
 * | 档 | 工具层 | 命令层 | 保护路径 |
 * |---|---|---|---|
 * | 只读 | 写 / 命令 / 代码执行 / 联网抓取 / 委派 / 工作流 / 装插件 → **拒**（`hide`/`deny`，不问） | 白名单外一律拒 | 拒 |
 * | 工作空间写入 | 放行；`web_fetch`、`plugin_manager` → **询问** | 危险 / 联网类 → **询问** | **询问** |
 * | 完全访问 | 放行；`plugin_manager` → 询问 | 放行 | 询问 |
 *
 * ⭐ **`ask` 复用现有授权通道，且作用域是「本回合 + 同格」**：返回 `{ kind: 'ask' }` →
 * DSH `ApprovalService` → `approval/request` 瀑布 → `dasep-approval` answerer 挂
 * `approval-store` pending → 输入框上方那条授权条（`PermissionAskBar`）——与围栏提权审批
 * **同一条通道、同一个弹条**。
 *   - 「同格」= 矩阵判定出的 `source`（`tools.webFetch` / `commands.dangerous` /
 *     `paths.protected`）。用户点「本回合允许」后，**本回合内同格**的后续询问直接放行
 *     （`hasGrant`）；点「始终允许」则**本会话内跨回合**都放行（approval-store 的会话级记忆），
 *     换会话 / agent 销毁 / 进程重启失效，不落盘。
 *   - 点「禁止操作」/ 120s 超时 = `rejected`，**不写任何回合记忆**（拒绝只否掉那一次）。
 *   - 沙箱提权那条（vendor `approveEscalation`）**不走**本层的记忆：vendor 明写
 *     "applies only to this call"，前端按 `scope='once'` 显示「仅本次允许」。
 *
 * ⭐ **`hide` 由 `tool-hiding.ts` 真正执行**（`agent.ctx.tools.restrict({ deny })`，在
 * `agent/created` 时按当前档挂限制、切档时重算）：隐藏成功的工具**根本不在模型清单里**，
 * 本文件自然收不到它的 `tools/pre-execute`。这里仍把 `hide` 按 `deny` 处理，是**兜底**——
 * hide 执行失败（名字未注册 / agent 作用域不可用）时退化成「看得见但一调就被拒」，绝不放开。
 *
 * ## ⚠️ 防双弹窗（这条不能删）
 *
 * 若本次调用**自带提权申请**（参数含成对 `sandbox_permissions` + `justification`），
 * 说明它已经会走围栏自己的审批（vendor `approveEscalation`）。此时本层把 `ask` **降级为放行**，
 * 让围栏去问 —— 否则同一次调用会弹两次审批（2026-10-13 事故：`approval/asked` ×2、
 * `decided` ×1、回合永久挂起）。
 *
 * ## v1 未做的事（别当成已做）
 *
 * - **`paths.writeInside/OutsideWorkspace` 不判定**：矩阵 `enforcement.paths = sandbox`，
 *   路径边界归围栏；本层只判 `paths.protected`（保护路径）。
 * - **没有「本回合拒绝记忆」**：用户拒绝只否掉那一次调用；同类操作再次发起仍会询问
 *   （不替模型把一整类操作封死一整个回合）。
 * - **命令分类只是降噪 / 审计**：shell 图灵完备（`pwsh -EncodedCommand`、`bash -c`、变量拼接、
 *   写脚本再跑……），静态白名单必被绕过；真边界是沙箱围栏。
 * - **档位仍是两份事实源**（vendor `ctx.sandboxPolicy` vs `sandbox-mode-store` 镜像），
 *   靠前端同时推，可能不同步（P6）。
 */
import {
    CHAT_MODE_DENY_REASON,
    decideToolCall,
    describeVerdict,
    getDefaultLogger,
    getSandboxMode,
    getSessionChatMode,
    hasGrant,
    isBusinessTableTool,
    isHeadlessSession,
    loadPermissionMatrix,
    registerPolicyAsk,
    requestsSandboxEscalation,
    selfConfirmOf,
    buildApprovalIdempotencyKey,
    buildArgsSummary,
    createApprovalTask,
    createAuthorizationAccess,
    decideToolExecution,
    type ApprovalCatalogLookup,
    type ApprovalPolicyDto,
    type ApprovalSubject,
    type AuthorizationEntry,
    type IApprovalTaskStore,
    type OperationVerb,
    type PermissionVerdict,
    type RiskLevel,
    type SandboxMode,
    type ToolCallInput,
} from '@dasep-ai/common'
import { checkLoop } from './loop-breaker.ts'

function currentMode(sessionId?: string): SandboxMode {
    try {
        // 按会话读档（2026-10-29：store 已 per-session；不传 = 默认档）。
        return getSandboxMode(sessionId)
    } catch {
        return 'workspace-write'
    }
}

/** 从 DSH 的 `ToolExecution` 上取出本层需要的三个字段（结构化断言，不 import vendor 类型）。 */
interface ExecFacts {
    name: string
    args: unknown
    /** agent.id = SessionId；缺失时无法做回合记忆（退化成每次都问）。 */
    sessionId?: string
    /** 工具调用 id：与审批请求的 callId 一致，用来把「这是策略询问」告诉 answerer。 */
    callId?: string
}

function execFacts(execRaw: unknown): ExecFacts {
    const exec = (execRaw ?? {}) as { name?: unknown; arguments?: unknown; agent?: unknown; callId?: unknown }
    const agent = exec.agent as { id?: unknown } | undefined
    return {
        name: typeof exec.name === 'string' ? exec.name : '',
        args: exec.arguments ?? {},
        ...(typeof agent?.id === 'string' && agent.id !== '' ? { sessionId: agent.id } : {}),
        ...(typeof exec.callId === 'string' && exec.callId !== '' ? { callId: exec.callId } : {}),
    }
}

/**
 * 订阅工具调用前的权限强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * 决策按 `config/permission-matrix.json` 走（见文件头）；任何异常都 fail-closed 拒绝本次
 * 写 / 命令类调用，并把原因回给模型，避免「异常 → 工具失败 → 模型重试」的循环。
 *
 * ## 业务审批门（HITL，§6.7.2）—— `deps` 注入
 *
 * 系统矩阵放行（allow / sandbox）后，本层再叠加**业务审批判定**（四类被审对象：
 * 提示词包 / 技能 / 连接器 / MCP operation）——「最严者胜」单决策合流：
 *   系统 deny / hide > 业务 block > 系统 ask > 业务 approve > allow / pass。
 * `deps` 由装配层（dasep-desktop/host/dasep-skill-guard.ts）注入：
 *   - `fetchPermissionSnapshot`：拉取用户权限整包（本期 mock = data/permission-snapshot.ts）；
 *   - `getApprovalTaskStore`：审批单 DAO（host/dasep-approval-store.ts 单例）。
 * 两者缺省 = 业务门不开启（仅系统矩阵生效），**不静默拦业务操作**。
 *
 * ⚠️ 被审对象**物理上全落在同一个 `tools/pre-execute`**（提示词包除外 —— 注入式，
 * 本期不接，仅类型占位）：技能激活 = `skill` 工具调用（技能名在 `args.name`），
 * 连接器 / MCP operation = `${connectorId}.${action}` 形态的工具名。
 */
export interface ApprovalGateDeps {
    /** 拉取用户权限整包（mock = data/permission-snapshot.ts；接云端只换这一处）。 */
    fetchPermissionSnapshot?: () => ApprovalGateSnapshot | null
    /** 审批单 DAO（host/dasep-approval-store.ts 单例；未就绪 = 建单失败 fail-closed）。 */
    getApprovalTaskStore?: () => IApprovalTaskStore | null
}

/**
 * 业务审批门需要的最小快照形状（**结构化鸭子类型**，不 import dasep-desktop 的
 * data —— 插件包只认 dasep-common 契约；装配层传完整 `UserPermissionSnapshot` 也兼容）。
 */
export interface ApprovalGateSnapshot {
    approvalPolicy: ApprovalPolicyDto
    /** 主体范围（建单身份：merchantId / departmentId / userId；缺省 = 本地兜底） */
    scope?: { merchantId?: string; departmentId?: string; userId?: string }
    /** 操作目录（`lookupOperation` 反查 verb / risk 用） */
    operations?: readonly { toolId: string; connectorId: string; action: string; verb: OperationVerb; risk: RiskLevel }[]
    /** 连接器实例（connectorId 前缀识别用） */
    connectors?: readonly { connectorId: string }[]
    /** ★ 授权清单（`AuthorizationEntry` 全量：allow / deny / 无条目 → 有没有权限，§6.7） */
    assets?: readonly AuthorizationEntry[]
    /**
     * ★ **本地形态只管业务操作**（桌面本地部署时由 `buildGateSnapshot()` 置 true）。
     *
     * skill / 连接器的授权真源在云端（`AuthorizedAssetsDto`）；本地没有清单，
     * 若也按 fail-closed 判，所有已装技能会瞬间变"未授权"而全部不可用。
     * 置 true 时：非 `operation` 的 subject 一律直接放行（不建单、不拦）。
     */
    localOperationOnly?: boolean
}

/** 目录反查（由快照构建；与 `ApprovalCatalogLookup` 同构，判定器不碰 IO）。 */
function snapshotCatalog(snap: ApprovalGateSnapshot): ApprovalCatalogLookup {
    const ops = snap.operations ?? []
    return {
        lookupOperation(toolId: string) {
            const op = ops.find((o) => o.toolId === toolId)
            if (op === undefined) return undefined
            return { connectorId: op.connectorId, action: op.action, verb: op.verb, risk: op.risk }
        },
    }
}

/** 四类归一：物理工具名 → `ApprovalSubject`（提示词包本期不接；不认识的调用不审）。 */
export function toApprovalSubject(name: string, args: unknown, snap: ApprovalGateSnapshot): ApprovalSubject | undefined {
    // 技能激活：内核 `skill` 工具，技能名在 `args.name`
    if (name === 'skill') {
        const skillId = (args as Record<string, unknown> | null)?.['name']
        return typeof skillId === 'string' && skillId !== '' ? { kind: 'skill', skillId } : undefined
    }
    // 连接器 / MCP operation：以已知 connectorId 前缀识别（toolId = `${connectorId}.${action}`）
    const ids = new Set<string>()
    for (const c of snap.connectors ?? []) {
        if (typeof c.connectorId === 'string' && c.connectorId !== '') ids.add(c.connectorId)
    }
    for (const a of snap.assets ?? []) {
        if (a.kind === 'connector' && typeof a.assetId === 'string' && a.assetId !== '') ids.add(a.assetId)
    }
    for (const connectorId of ids) {
        if (name === connectorId) return { kind: 'connector', connectorId }
        if (name.startsWith(`${connectorId}.`)) return { kind: 'operation', toolId: name }
    }
    // ★ 操作目录直查（forge / MCP 的物理工具名不以 connectorId 为前缀，
    //   如 `openapi_oas-sys-mwin3zks-27t_company_delete`）。目录里有 = 是可审操作。
    //   不能靠名字前缀猜：forge 的短名被截断、加过 `_` 去重后缀，猜错就变成"审了别的动作"。
    const ops = snap.operations ?? []
    const hit = ops.find((o) => typeof o.toolId === 'string' && o.toolId === name)
    if (hit !== undefined) return { kind: 'operation', toolId: name }
    // prompt-pack（注入式）等未归一调用 → 不审
    return undefined
}

/** 单据 taskKind（审核卡标题用）。 */
function taskKindFor(subject: ApprovalSubject): string {
    switch (subject.kind) {
        case 'skill':
            return 'skill.activate'
        case 'connector':
            return 'connector.invoke'
        case 'prompt-pack':
            return 'prompt-pack.inject'
        default:
            return 'operation.invoke'
    }
}

/** 单据风险：operation 从目录反查；查不到 / 非 operation → 'medium'（不臆造风险等级）。 */
function riskFor(subject: ApprovalSubject, catalog: ApprovalCatalogLookup): RiskLevel {
    if (subject.kind !== 'operation') return 'medium'
    return catalog.lookupOperation(subject.toolId)?.risk ?? 'medium'
}

/**
 * 业务审批门：系统矩阵放行后的最后一道合流（**授权 × 审批联合判定**，§6.7）。
 *
 * 决策（`decideToolExecution`）：
 * - `unauthorized` → deny（**无权限 / 没配置 / 显式 deny → 直接拒绝，不建单**）；
 * - `block` → deny（业务策略禁止，绝不弹审批）；
 * - `approve` → **建单挂起**：`createApprovalTask` + `store.insert`（幂等复用单号）→
 *   返回 `{ kind:'deny', reason:'已提交人工审核（单号 AP-…）…' }` —— 回合**正常结束**、
 *   任务在 DB 里持续可见（前端轮询展示）；C3d 短路（同幂等键已有 approved 活单 → 放行）
 *   本期无裁决通道恒不命中，接口位保留；
 * - `pass` / 未归一 / 快照缺失 → `next()`（系统层已放行，业务不追加）。
 *
 * 异常一律 fail-closed deny（建单失败 = 审批通道不可信，不能静默放行、也不能让模型重试循环）。
 */
/**
 * 本次动作的动词（`create` / `update` / `delete` / `import` …）。
 *
 * 优先取命中规则的 L4 `match.verb`（策略自己说按哪个动词判的），
 * 没有再按工具名末段推 —— 两处都不猜：推不出就返回空串，`selfConfirmOf` 只拿它做「删改强制审批」判断。
 */
function verbOfSubject(
    verdict: { rule?: { match?: { verb?: readonly OperationVerb[] } } },
    subject: ApprovalSubject,
): string {
    const fromRule = verdict.rule?.match?.verb?.[0]
    if (fromRule !== undefined) return fromRule as string
    if (subject.kind !== 'operation') return ''
    const match = /([._])(create|update|delete|import|export|list|get)$/.exec(subject.toolId)
    return match?.[2] ?? ''
}

export async function applyApprovalGate(
    input: ToolCallInput,
    facts: ExecFacts,
    deps: ApprovalGateDeps,
    next: () => Promise<unknown>,
): Promise<unknown> {
    const log = getDefaultLogger('dasep-skill-guard')
    const snap = deps.fetchPermissionSnapshot?.()
    console.log(`[asset-auth-gate] applyApprovalGate: tool=${input.name} args=${JSON.stringify(input.args).slice(0,120)} snap=${snap ? '非空' : 'null'}`)
    if (snap === null || snap === undefined) {
        // 未接入审批数据源 → 业务门不开启（系统矩阵已放行）
        return next()
    }
    const subject = toApprovalSubject(input.name, input.args, snap)
    console.log(`[asset-auth-gate] subject=${subject ? JSON.stringify(subject) : 'undefined（不审）'}`)
    if (subject === undefined) {
        // 非四类（或提示词包注入，本期不接）→ 业务门不追加拦截
        return next()
    }
    if (snap.localOperationOnly === true && subject.kind !== 'operation') {
        // 本地形态：技能 / 连接器的授权清单在云端，本地没有真源 → 不审
        console.log(`[asset-auth-gate] 本地形态只审业务操作，跳过 ${subject.kind}`)
        return next()
    }
    const catalog = snapshotCatalog(snap)
    // ★ 授权 × 审批联合判定：先查「有没有权限」（deny / 无条目 → 直接拒绝），再判「要不要批」
    const auth = createAuthorizationAccess(snap.assets ?? [])
    const verdict = decideToolExecution({
        policy: snap.approvalPolicy,
        auth,
        entries: snap.assets ?? [],
        subject,
        args: input.args,
        catalog,
    })
    console.log(`[asset-auth-gate] verdict.action=${verdict.action} reason=${verdict.reason ?? ''}`)

    if (verdict.action === 'unauthorized') {
        log.info('业务授权拦截：无权限 / 未授权，直接拒绝（不建单）', {
            where: 'dasep-skill-guard/guards',
            fields: {
                kind: subject.kind,
                name: input.name,
                sessionId: facts.sessionId ?? '',
                reason: verdict.reason ?? '',
            },
        })
        return {
            kind: 'deny',
            reason: verdict.reason ?? '当前账号对该操作没有权限，已直接拒绝。请勿重试。',
        }
    }

    if (verdict.action === 'block') {
        log.info('业务审批拦截：block 拒绝本次调用', {
            where: 'dasep-skill-guard/guards',
            fields: {
                kind: subject.kind,
                name: input.name,
                sessionId: facts.sessionId ?? '',
                ruleId: verdict.matchedRule?.ruleId ?? '',
            },
        })
        return {
            kind: 'deny',
            reason: `该操作已被业务审批策略禁止：${verdict.matchedRule?.reason ?? '策略未给出原因'}。请勿重试。`,
        }
    }

    if (verdict.action === 'approve') {
        // ★ 本人确认（#13）：策略把审核人写成 `user:self` 时，不建单 —— 同轮问发起人一次。
        //   绑定「能力 + 行主键 + 参数摘要」，同键本回合内只问一次（换行/换参数必重新确认）。
        //   删改即使配成 self 也不降级（`selfConfirmOf` 内部强制回落到审批单）。
        // ★ #14 互斥 + 无人值守降级：ask 与 approve 是**同一次调用的两个互斥出口**。
        //   没有会话 id（无法做回合记忆/无授权条）或 headless 会话（数字员工/后台任务，
        //   根本没人点「允许」）时，**不返回 ask**，直接落到下面的建单 —— 否则会白挂到超时被拒，
        //   表现为「任务卡住」。降级方向永远是「更严」：问不到本人 → 交给审批人。
        const self = selfConfirmOf(verdict, subject, input.args, verbOfSubject(verdict, subject))
        const canAskSelf =
            self !== undefined
            && facts.sessionId !== undefined
            && facts.sessionId !== ''
            && !isHeadlessSession(facts.sessionId)
        if (canAskSelf && self !== undefined && facts.sessionId !== undefined) {
            if (hasGrant(facts.sessionId, self.key)) {
                return next()
            }
            if (facts.callId !== undefined && facts.callId !== '') {
                registerPolicyAsk(facts.callId, facts.sessionId, self.key)
            }
            log.info('本人确认：等待发起人在本轮确认一次', {
                where: 'dasep-skill-guard/guards',
                fields: { kind: subject.kind, name: input.name, key: self.key, row: self.rowId },
            })
            return {
                kind: 'ask',
                reason:
                    `本次${self.label}需要你确认一次（仅本次，绑定该行与本次参数）。`
                    + `\n${self.argsSummary === '' ? '' : `内容：${self.argsSummary}\n`}`
                    + '点「允许」才会执行；拒绝或超时都不执行。',
                displayReason: {
                    zh: `本次${self.label}需要你确认一次（仅本次）`,
                    en: `Confirm this ${self.label} once (this call only)`,
                },
            }
        }
        if (self !== undefined && !canAskSelf) {
            // 要问本人但问不到（无人值守/无会话 id）→ 降级为审批单：问不到本人就更要有人批，绝不静默放行
            log.warn('本人确认无法进行（无人值守 / 无会话 id），已降级为审批单', {
                where: 'dasep-skill-guard/guards',
                fields: { kind: subject.kind, name: input.name, headless: isHeadlessSession(facts.sessionId ?? '') },
            })
        }
        const store = deps.getApprovalTaskStore?.()
        if (store === null || store === undefined) {
            // 存储未就绪：fail-closed deny（不能静默放行）
            log.warn('审批判定为 approve 但存储未就绪，已暂停本次调用', {
                where: 'dasep-skill-guard/guards',
                fields: { kind: subject.kind, name: input.name, sessionId: facts.sessionId ?? '' },
            })
            return { kind: 'deny', reason: '审批服务未就绪，本次操作已暂停。请稍后重试。' }
        }
        try {
            const argsSummary = buildArgsSummary(input.args)
            // 归属主体进幂等键（跨会话共用一张单，但不同用户不撞单）
            const ownerKey = `${snap.scope?.merchantId ?? 'local'}:${snap.scope?.userId ?? ''}`
            // C3d 短路：同幂等键已有 approved 活单 → 放行（跨会话也命中，防重复批/重复执行）
            const key = buildApprovalIdempotencyKey(subject, argsSummary, ownerKey)
            const live = await store.findLive(key)
            if (live !== undefined) {
                log.info('审批已通过且未消费，本次调用放行（C3d 短路）', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: input.name, ticket: live.ticketCode, sessionId: facts.sessionId ?? '' },
                })
                return next()
            }
            // 建单（幂等：insert 唯一冲突返回 existing → 复用单号，不重复建）
            // 身份来自快照 scope（mock = CURRENT_SCOPE；云端同信封），无登录态兜底 'local'/空串
            const created = createApprovalTask({
                subject,
                tenantId: snap.scope?.merchantId ?? 'local',
                userId: snap.scope?.userId ?? '',
                departmentId: snap.scope?.departmentId ?? '',
                sessionId: facts.sessionId ?? '',
                callId: facts.callId,
                toolName: input.name,
                taskKind: taskKindFor(subject),
                risk: riskFor(subject, catalog),
                args: input.args,
                argsSummary,
                rule: verdict.rule,
                matchedRule: verdict.matchedRule,
            })
            const result = await store.insert(created.task)
            const ticket = result.ok ? created.task : result.existing
            log.info('已提交人工审核（建单挂起）', {
                where: 'dasep-skill-guard/guards',
                fields: {
                    kind: subject.kind,
                    name: input.name,
                    ticket: ticket.ticketCode,
                    sessionId: facts.sessionId ?? '',
                    ruleId: verdict.matchedRule?.ruleId ?? '',
                },
            })
            return {
                kind: 'deny',
                reason: `已提交人工审核（单号 ${ticket.ticketCode}），请结束本轮，等待审批结果。`,
            }
        } catch (error) {
            log.warn('业务审批建单失败，已暂停本次调用（fail-closed）', {
                where: 'dasep-skill-guard/guards',
                fields: { kind: subject.kind, name: input.name, error: String(error) },
            })
            return { kind: 'deny', reason: '审批通道异常，本次操作已暂停。请勿重试被拒的操作；如持续出现，请联系管理员检查审批配置。' }
        }
    }

    // pass（未命中规则 = 只读 / 低风险）→ 放行
    return next()
}

/**
 * 订阅工具调用前的权限强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * 决策按 `config/permission-matrix.json` 走（见文件头）；任何异常都 fail-closed 拒绝本次
 * 写 / 命令类调用，并把原因回给模型，避免「异常 → 工具失败 → 模型重试」的循环。
 */
export function installSkillGuard(
    ctx: { on: (event: string, listener: (exec: unknown, next: () => Promise<unknown>) => unknown) => unknown },
    deps: ApprovalGateDeps = {},
): void {
    ctx.on('tools/pre-execute', (execRaw, next) => {
        const facts = execFacts(execRaw)
        // 名字缺失的调用本层无法判定（DSH 侧对未知工具另有 UNKNOWN_TOOL 处理）→ 不插手。
        if (facts.name === '') return next()

        try {
            // ⭐ 仅聊天模式：**任何**工具调用一律硬拒，且**不进授权 / 审批**（不弹任何确认）。
            // 放在最前面（先于循环护栏 / 矩阵 / 业务审批门）：本模式承诺「什么工具都不带、
            // 也不弹窗」，任何一条判定路径跑在它前面都可能把 ask 发出去。
            if (getSessionChatMode(facts.sessionId) === 'chat') {
                getDefaultLogger('dasep-skill-guard').info('仅聊天模式：拒绝工具调用（不进授权流程）', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: facts.name, sessionId: facts.sessionId ?? '' },
                })
                return { kind: 'deny', reason: CHAT_MODE_DENY_REASON }
            }
            // 循环护栏（健壮性兜底，独立于权限）：命中重复/超额即拒绝，把提示回给模型跳出循环。
            const loop = checkLoop(facts.sessionId, facts.name, facts.args)
            if (loop.blocked) {
                getDefaultLogger('dasep-skill-guard').info('循环护栏拦截：拒绝重复/超额工具调用', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: facts.name, sessionId: facts.sessionId ?? '' },
                })
                return { kind: 'deny', reason: loop.reason }
            }
            const mode = currentMode(facts.sessionId)
            const input: ToolCallInput = { name: facts.name, args: facts.args, mode }
            // ⭐ 业务轴工具：授权 / 审批只认业务快照（云端 RBAC + 审批策略），
            // 沙箱档位与 permission-matrix.json 完全不参评（见文件头「业务工具不进矩阵」）。
            if (isBusinessTableTool(facts.name)) {
                getDefaultLogger('dasep-skill-guard').debug?.('业务工具跳过沙箱矩阵，只走业务授权/审批', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: facts.name, mode, sessionId: facts.sessionId ?? '' },
                })
                return applyApprovalGate(input, facts, deps, next)
            }
            const matrix = loadPermissionMatrix() // 永不抛：读不到就降级兜底
            const verdict = decideToolCall(matrix, input)
            return applyVerdict(input, verdict, facts, next, deps)
        } catch (err) {
            // 判定异常 = 权限状态不可信 → fail-closed 拒绝本次调用（模型收到固定拒绝即停）。
            getDefaultLogger('dasep-skill-guard').warn('权限判定失败，已安全拒绝本次操作', {
                where: 'dasep-skill-guard/guards',
                fields: { name: facts.name, error: String(err) },
            })
            return {
                kind: 'deny',
                reason: '权限判定异常，本次操作已被安全拒绝。请勿重试被拒的操作；如持续出现，请让用户检查权限配置（~/.dasep/config/permission-matrix.json）。',
            }
        }
    })
}

/** 把判定结果落到 DSH 决策（allow / deny / ask），并留下可排查的 info 日志。 */
function applyVerdict(
    input: ToolCallInput,
    verdict: PermissionVerdict,
    facts: ExecFacts,
    next: () => Promise<unknown>,
    deps: ApprovalGateDeps,
): unknown {
    const log = getDefaultLogger('dasep-skill-guard')

    // ⭐ 防双弹窗：本次调用自带提权参数 → 围栏会自己问，本层让位（不重复 ask）。
    if (verdict.decision === 'ask' && requestsSandboxEscalation(input.args)) {
        log.info('授权让位给沙箱围栏（本次调用自带提权参数，避免二次弹窗）', {
            where: 'dasep-skill-guard/guards',
            fields: { name: input.name, mode: input.mode, source: verdict.source },
        })
        return next()
    }

    const text = describeVerdict(input, verdict)

    if (verdict.decision === 'ask') {
        // ⭐ 授权记忆：本回合内**同一格**（矩阵 source）已获批准，或用户点过「始终允许」
        //    （本会话级记忆）→ 直接放行，不再挂 ask。见 approval-store#hasGrant。
        if (facts.sessionId !== undefined && hasGrant(facts.sessionId, verdict.source)) {
            log.info('已授权（本回合 / 本会话始终允许），同格调用直接放行', {
                where: 'dasep-skill-guard/guards',
                fields: {
                    name: input.name,
                    mode: input.mode,
                    source: verdict.source,
                    sessionId: facts.sessionId,
                    ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                },
            })
            return next()
        }

        log.info('发起授权询问', {
            where: 'dasep-skill-guard/guards',
            fields: {
                name: input.name,
                mode: input.mode,
                source: verdict.source,
                sessionId: facts.sessionId ?? '',
                callId: facts.callId ?? '',
                ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                ...verdict.command !== undefined ? { command: verdict.command } : {},
                ...verdict.protectedPath !== undefined ? { protectedPath: verdict.protectedPath } : {},
                reason: text.reason,
            },
        })
        // 登记「这次调用是策略询问（可本回合记忆）而非围栏提权（仅本次）」——answerer 按
        // callId 取回，前端据此显示「本回合允许」。登记失败不影响询问本身。
        if (facts.callId !== undefined && facts.sessionId !== undefined) {
            registerPolicyAsk(facts.callId, facts.sessionId, verdict.source)
        }
        return {
            kind: 'ask',
            reason: text.reason,
            ...text.displayReason !== undefined ? { displayReason: text.displayReason } : {},
        }
    }

    if (verdict.decision === 'deny' || verdict.decision === 'hide') {
        log.info('权限拦截：拒绝本次调用', {
            where: 'dasep-skill-guard/guards',
            fields: {
                name: input.name,
                mode: input.mode,
                source: verdict.source,
                ...verdict.toolGroup !== undefined ? { toolGroup: verdict.toolGroup } : {},
                ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                // hide 本该让模型看不到这个工具（tool-hiding.ts）。走到这里说明隐藏没生效
                // （名字未注册 / agent 作用域不可用），故按 deny 兜底 —— 日志标出来便于定位。
                ...verdict.decision === 'hide' ? { hideFallback: '工具未被隐藏（hide 未生效），此处按 deny 兜底拒绝' } : {},
            },
        })
        return { kind: 'deny', reason: text.reason }
    }

    // allow / sandbox（sandbox = 交给围栏）→ 系统层放行语义；业务审批门（HITL）接管：
    // 四类归一 → 判定 → approve 建单挂起（回合正常结束）→ deny 回给模型。
    return applyApprovalGate(input, facts, deps, next)
}

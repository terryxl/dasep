/**
 * 业务审批策略**本地默认值**的加载器 + 编译器：`~/.dasep/config/business-approval.json`
 * → {@link ApprovalPolicyDto}。
 *
 * ## 这个模块解决什么
 *
 * 本地单机与 SaaS 的判定链是同一条（`judgeTableWrite` → `decideToolExecution` → 建单 →
 * `executeLocal`），差别只在**策略数据从哪来**。SaaS 由云端下发 `ApprovalPolicyDto`；
 * 本地此前是两处写死的常量（`dasep-business/backend/src/data/approval-policy.ts` 与
 * `dasep-desktop/data/asset-auth.mock.ts`），互不一致。本模块把本地这一侧收成一份
 * **用户可手改的配置文件**，编译产物仍是云端那份契约 ⇒ 切云只改「读哪里」。
 *
 * ## 与 `permission-matrix.json` 是两张表（★ 别合）
 *
 * 矩阵管**本地沙箱能力边界**（能不能写盘 / 跑命令），本文件管**业务动作要不要人批**。
 * 业务表工具（`isBusinessTableTool`）明文不进矩阵（见 `business-tools.ts` 文件头）。
 *
 * ## 读取口径（与 `sandbox-policy/permission-matrix.ts` 同款）
 *
 * - 路径 = `getConfigRoot()/business-approval.json`；dev 由 `scripts/dev-all.js` 的
 *   `ensureRuntimeConfig()` 播种，装机由安装器拷贝（同一份仓库 `config/business-approval.json`）。
 * - **按 mtime 缓存**：用户手改立即生效，不必重启 DSH。
 * - 任何失败（缺文件 / 坏 JSON / 结构不符 / 未知版本）→ 降级到 {@link builtinBusinessApprovalConfig}
 *   并打 warn，**绝不抛**。降级不是"放行"：内置默认同样是「写类 ⇒ 建单」，只是少了可配项。
 *
 * ## 本地「自己审自己」的写法（★ 容易踩）
 *
 * `approver.resolve = 'user:self'` 是**同轮弹确认条、不建单**（`self-confirm.ts`），
 * 且 `update` / `delete` 还会被强制回落到审批单 ⇒ 与云端流程不一致。
 * 本地要用 {@link LOCAL_SELF_APPROVER}（`'user:current'`）：**照常建单，审核人解析成本人**。
 *
 * 口径：`docs/dasep/business-approval-config.zh.md`、`docs/dasep/business-approval.zh.md` §6.4。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigRoot } from '../paths/config.ts'
import { getDefaultLogger } from '../log/index.ts'
import { hashString } from './approval-task-builder.ts'
import { OPERATION_VERBS } from './asset-catalog.types.ts'
import type { OperationVerb, RiskLevel } from './asset-catalog.types.ts'
import type { ApprovalAction, ApprovalMatch, ApprovalRule, ApprovalRuleLevel, ApproverSpec } from './approval-policy.types.ts'
import type { ApprovalPolicyDto } from './approval-policy.dto.ts'
import { AUTHORIZED_ASSET_KINDS, type AuthorizedAssetKind } from './authorization.types.ts'
import {
    normalizeBusinessAuthorization,
    resolveAssetEffect,
    type AuthorizationEffect,
    type BusinessAuthorizationConfig,
} from './business-authorization.ts'
import type { CapabilityKind } from '../schema/resource.types.ts'
import type { PermissionScope } from './permission-scope.types.ts'

/** 配置文件名（运行期配置目录下的名字）。 */
export const BUSINESS_APPROVAL_FILE = 'business-approval.json'

/** 本地形态的审核人约定值：**本人以审批单形式审核自己的操作**（≠ `user:self` 的同轮确认）。 */
export const LOCAL_SELF_APPROVER = 'user:current'

/** 本文件的源码定位（日志用）。 */
const WHERE = { file: 'dasep-common/src/permission-approval/business-approval-config.ts' }

/** 日志账号（与矩阵加载器同 scope，便于一起排查配置问题）。 */
const log = () => getDefaultLogger('dasep-permission')

/** 默认值里能表达的动作（`redact` / `limit` 要参数，本地不用）。 */
const DECISION_KINDS = ['pass', 'approve', 'block'] as const

/** `defaults` 可以写的键：契约 verb + 三个常用同义词（`import` / `list` / `get`）。 */
const VERB_ALIASES: Readonly<Record<string, OperationVerb>> = {
    import: 'create', // 批量导入 ≡ 批量新建（§6.9.2 ①）
    list: 'query',
    get: 'query',
}

/** 一条 verb 默认。 */
export interface BusinessApprovalDefault {
    decision: (typeof DECISION_KINDS)[number]
    /** 具名审核人（指向 `approvers`）；`decision === 'approve'` 时必填 */
    approver?: string
    /**
     * 这一类操作的**期望风险标注**（将来喂 `OperationDescriptor.risk`，见 P1-2）。
     *
     * ⚠️ **不参与规则匹配**（`compileApprovalPolicy` 不会把它写进 `match.risk`）：
     * 目录一侧现在的写类一律 `high`，若拿它当匹配条件，`update: medium` 就会静默不命中
     * 而让修改**直接放行**。按风险细分请写 `rules`（L4 + `risk` 显式声明）。
     */
    risk?: RiskLevel
    /** 覆盖内置文案 */
    reason?: string
}

/**
 * 配置文件归一化后的形状（**不含** `revision` / `fetchedAt` —— 那两个由编译期补）。
 *
 * `identity` 与 `PermissionScope` 同名同义，避免"配置文件一套字段名、契约另一套"。
 */
export interface BusinessApprovalConfig {
    version: number
    identity: PermissionScope
    approvers: Readonly<Record<string, ApproverSpec>>
    defaults: Readonly<Partial<Record<OperationVerb, BusinessApprovalDefault>>>
    /** 覆盖规则（`ApprovalRule` 同形；`approver` 可写成 `approvers` 里的名字） */
    rules: readonly ApprovalRule[]
    fallback: { unlistedWriteLike: 'pass' | 'approve' | 'block' }
    notify?: { channels: readonly string[]; remindAfter?: string }
    /**
     * 授权覆盖（可选；缺省 = 「登记即 allow」，与现状一致）。
     *
     * 只用于**收窄**：本地部署了工具不等于能用，可按系统 / 能力 / 工具名 deny。
     * 编译成 `ApprovalPolicyDto` 时**整段忽略**（wire 形状不变）。
     */
    authorization?: BusinessAuthorizationConfig
    /** 可选：显式策略版本（缺省按内容哈希生成） */
    policyRevision?: string
}

/**
 * 单个工具的**自定义审批档位**（设置页「页面功能按钮」里点出来的东西）。
 *
 * 三档（UI 上的第四档「跟随默认」= 不写进文件，见 `business-approval-overrides.ts`）：
 * - `approve`：这个按钮必须建单（覆盖全局默认里的 `pass`）；
 * - `pass`   ：这个按钮直接放行（覆盖全局默认里的 `approve`）；
 * - `block`  ：直接拒绝，连审批单都不建（"这张表单永远不许 AI 动这个按钮"）。
 */
export type ApprovalOverrideEffect = 'approve' | 'pass' | 'block'

/** 一条自定义档位：以 **toolId**（能力 id `<systemId>.<resource>.<kind>`）为落点。 */
export interface ApprovalOverrideEntry {
    readonly toolId: string
    readonly effect: ApprovalOverrideEffect
}

/** 编译期可注入的版本戳（缺省：`revision = 'local'`、`fetchedAt = now`）。 */
export interface CompileApprovalPolicyOptions {
    revision?: string
    policyRevision?: string
    fetchedAt?: string
    /**
     * 系统 / 表单级的自定义档位（**排在所有规则之前**，因此必定压过全局默认）。
     *
     * 传进来的顺序就是优先级顺序（同 toolId 以第一条为准，后面的忽略）。
     */
    overrides?: readonly ApprovalOverrideEntry[]
}

interface CacheEntry {
    file: string
    mtimeMs: number
    config: BusinessApprovalConfig
}

let cache: CacheEntry | null = null

/**
 * "配置文件不存在"只提示**一次**（按路径记）。
 *
 * 为什么：干净装机没有该文件时，`resolveEffectivePolicy()` 每次判定（点按钮、每轮对话、
 * MCP 调用）都会走到下面的 catch —— 不去重就会把日志刷满，真正的问题反而看不见。
 * 文件后来被创建（`statSync` 成功）时清掉标记，之后再被删会重新提示一次。
 */
let missingFileNotified: string | undefined

/** 配置文件绝对路径（`~/.dasep/config/business-approval.json`）。 */
export function businessApprovalConfigPath(): string {
    return join(getConfigRoot(), BUSINESS_APPROVAL_FILE)
}

/** 清空 mtime 缓存（测试与热重载用；正常路径靠 mtime 自动失效）。 */
export function resetBusinessApprovalConfigCache(): void {
    cache = null
    missingFileNotified = undefined
}

/**
 * 读取本地默认审批策略。**永不抛异常**：任何问题都降级到内置默认并打 warn。
 *
 * @param options.file - 指定文件（测试用）；缺省走 {@link businessApprovalConfigPath}。
 * @param options.refresh - 忽略 mtime 缓存强制重读。
 */
export function loadBusinessApprovalConfig(options: { file?: string; refresh?: boolean } = {}): BusinessApprovalConfig {
    const file = options.file ?? businessApprovalConfigPath()
    try {
        const mtimeMs = statSync(file).mtimeMs
        if (!options.refresh && cache !== null && cache.file === file && cache.mtimeMs === mtimeMs) {
            return cache.config
        }
        const config = normalizeBusinessApprovalConfig(JSON.parse(readFileSync(file, 'utf8')))
        if (config === null) {
            log().warn('业务审批策略结构不符，已降级到内置默认（写类仍会建单）', {
                where: `${WHERE.file}#loadBusinessApprovalConfig`,
                fields: { file },
            })
            return builtinBusinessApprovalConfig()
        }
        cache = { file, mtimeMs, config }
        missingFileNotified = undefined
        return config
    } catch (err) {
        // ENOENT 属预期（未播种 / 装机早期）：降级即可，不打断判定；且**只提示一次**。
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
            if (missingFileNotified !== file) {
                missingFileNotified = file
                log().info('业务审批策略文件不存在，已用内置默认（写类仍会建单；需要自定义时创建该文件即可）', {
                    where: `${WHERE.file}#loadBusinessApprovalConfig`,
                    fields: { file },
                })
            }
            return builtinBusinessApprovalConfig()
        }
        log().warn('业务审批策略不可用，已降级到内置默认（写类仍会建单）', {
            where: `${WHERE.file}#loadBusinessApprovalConfig`,
            fields: { file, error: String(err) },
        })
        return builtinBusinessApprovalConfig()
    }
}

/**
 * 归一化磁盘 JSON；结构不符返回 `null`（由调用方降级）。
 *
 * 校验口径：**能编译成一份可用的策略**就通过，多键少键不致命。
 * 唯一硬要求是「`decision: 'approve'` 必须指向一个真实存在的审核人」——否则建单会没有审核人
 * （fail-closed 抛错），那属于坏配置，宁可整份降级。
 */
export function normalizeBusinessApprovalConfig(raw: unknown): BusinessApprovalConfig | null {
    if (!isRecord(raw)) return null
    if (raw.version !== 1) return null // 未知版本：宁可降级，也不猜新字段语义
    const identity = normalizeIdentity(raw.identity)
    if (identity === null) return null
    const approvers = normalizeApprovers(raw.approvers)
    if (approvers === null) return null
    const defaults = normalizeDefaults(raw.defaults, approvers)
    if (defaults === null) return null
    const rules = normalizeRules(raw.rules, approvers)
    if (rules === null) return null

    const authorization = normalizeBusinessAuthorization(raw.authorization)
    const config: BusinessApprovalConfig = {
        version: 1,
        identity,
        approvers,
        defaults,
        rules,
        fallback: { unlistedWriteLike: normalizeFallback(raw.fallback) },
        ...normalizeNotify(raw.notify),
        ...(authorization === undefined ? {} : { authorization }),
        ...typeof raw.policyRevision === 'string' && raw.policyRevision.trim() !== ''
            ? { policyRevision: raw.policyRevision.trim() }
            : {},
    }
    return config
}

/**
 * 某个工具**当前配置下**的授权效果（`deny` 压过 `allow`）。
 *
 * 两个消费方（后端目录 `reflect-catalog`、桌面 `forge-operation-catalog`）都调它 ——
 * 于是「关掉某系统的删除」在页面按钮、对话窗口、MCP 出口是同一个结论。
 */
export function assetEffectOf(input: {
    systemId: string
    toolId: string
    capability?: CapabilityKind
}): AuthorizationEffect {
    return resolveAssetEffect(loadBusinessApprovalConfig().authorization, input)
}

/**
 * 内置默认（配置读不到时的降级表）。
 *
 * 只保住**当前已落地行为**：只读放行、写类一律建单（审核人 = 本人）。**不是配置文件的副本**——
 * 完整可配项只有 `config/business-approval.json` 一份，避免两处漂移。
 */
export function builtinBusinessApprovalConfig(): BusinessApprovalConfig {
    return {
        version: 1,
        identity: {
            merchantId: 'local',
            departmentId: 'local',
            departmentPath: ['local'],
            userId: 'local-user',
            userName: '本机用户',
            roles: ['local-owner'],
        },
        approvers: {
            self: { resolve: LOCAL_SELF_APPROVER, timeout: '24h', onTimeout: 'reject' },
        },
        defaults: {
            query: { decision: 'pass', risk: 'low' },
            create: { decision: 'approve', approver: 'self', risk: 'medium' },
            update: { decision: 'approve', approver: 'self', risk: 'medium' },
            delete: { decision: 'approve', approver: 'self', risk: 'high' },
            export: { decision: 'pass', risk: 'low' },
            approve: { decision: 'approve', approver: 'self', risk: 'high' },
            exec: { decision: 'approve', approver: 'self', risk: 'high' },
        },
        rules: [],
        fallback: { unlistedWriteLike: 'approve' },
    }
}

/**
 * 把本地默认策略编译成**与云端同形**的 {@link ApprovalPolicyDto}。
 *
 * 规则顺序 = 短路顺序（`matchApprovalRule` 自上而下、命中即停）：
 * 1. 配置里的 `rules`（最具体，放最前，可用于放宽某条默认）；
 * 2. `defaults` 逐 verb 展开的 L4 规则；
 * 3. `fallback.unlistedWriteLike` 兜底（**只覆盖写类且未在 defaults 里出现的 verb**）。
 *
 * `defaults.<verb>.risk` **只做标注、不进 `match`**（2026-11-20 修正）：把它当匹配条件会与
 * 目录侧硬编码的 `risk='high'` 漂移，导致写类规则静默不命中 ⇒ 直接放行。
 *
 * `defaultAction` 恒为 `pass`：写类已被第 2/3 条兜住，未命中只剩只读/低风险。
 */
export function compileApprovalPolicy(
    config: BusinessApprovalConfig,
    options: CompileApprovalPolicyOptions = {},
): ApprovalPolicyDto {
    const defaults = config.defaults
    const overrides = options.overrides ?? []
    // ★ 顺序 = 短路顺序。自定义档位**排最前**：它按 `toolId` 精确落在某个按钮上，
    //   而 `decideApproval` 是"第一条命中就停" —— 放前面才叫"覆盖默认"，放后面等于没写。
    const rules: ApprovalRule[] = [...overrideRulesOf(overrides, config.approvers), ...config.rules]

    for (const verb of OPERATION_VERBS) {
        const entry = defaults[verb]
        if (entry === undefined || entry.decision === 'pass') continue
        rules.push(ruleOfVerb(verb, entry, config.approvers))
    }

    // ★ 2026-11-23 用户口径：「没在默认配置里的 → 强制审核」。
    //
    // `defaultAction` 按契约只能是 `pass`（wire 形状不能改），所以"没配置就审"必须由编译期
    // 生成一条兜底规则来兜住那些**写类 verb 但 defaults 里没写**的情况。
    // 排在这里（defaults 之后）保证"显式写了 pass 的 verb"仍然放行 —— 只有**漏写**才被强行审核。
    //
    // 范围只含写类 + 审批 + 执行：`query`（查询/查看）与 `export`（导出）按用户口径放行，
    // 不塞进这条，否则"录到了就能查"就变成"查一次批一次"。
    const catchAll = OPERATION_VERBS.filter(
        (verb) => verb !== 'query' && verb !== 'export' && defaults[verb] === undefined,
    )
    if (catchAll.length > 0) {
        rules.push({
            ruleId: 'local-catch-all-write',
            level: 'platform',
            match: { layer: 'L4', verb: catchAll },
            action: 'approve',
            reason: '未在默认策略中列出的写操作，一律需要审核',
            displayReason: { zh: '该操作未配置，按默认要求审核', en: 'Unconfigured write operations require approval' },
            ...selfApproverOf(config.approvers) !== undefined ? { approver: selfApproverOf(config.approvers) } : {},
            mandatory: false,
        })
    }

    if (config.fallback.unlistedWriteLike !== 'pass') {
        const unlisted = OPERATION_VERBS.filter((verb) => verb !== 'query' && defaults[verb] === undefined)
        if (unlisted.length > 0) {
            rules.push({
                ruleId: 'local-fallback-write-like',
                level: 'platform',
                match: { layer: 'L4', verb: unlisted },
                action: config.fallback.unlistedWriteLike,
                reason: '本类写操作需要审核后才能执行',
                displayReason: { zh: '该操作需要审核后才能执行', en: 'This write operation requires approval' },
                ...config.fallback.unlistedWriteLike === 'approve'
                    ? { approver: selfApproverOf(config.approvers) }
                    : {},
                mandatory: false,
            })
        }
    }

    const identity = config.identity
    return {
        merchantId: identity.merchantId,
        departmentId: identity.departmentId,
        ...identity.departmentPath !== undefined ? { departmentPath: identity.departmentPath } : {},
        userId: identity.userId,
        ...identity.userName !== undefined ? { userName: identity.userName } : {},
        ...identity.roles !== undefined ? { roles: identity.roles } : {},
        ...identity.teamIds !== undefined ? { teamIds: identity.teamIds } : {},
        revision: options.revision ?? 'local',
        policyRevision: options.policyRevision ?? localPolicyRevision(config, overrides),
        fetchedAt: options.fetchedAt ?? new Date().toISOString(),
        rules,
        defaultAction: 'pass',
        ...config.notify !== undefined ? { notify: config.notify } : {},
    }
}

/**
 * 自定义档位 → 前置规则（L1 `asset: {kind:'operation', id: toolId}`，最精确的一档）。
 *
 * 同 `toolId` 只取第一条（后写的忽略）：避免"两条规则抢同一个按钮"时行为取决于书写顺序。
 */
function overrideRulesOf(
    overrides: readonly ApprovalOverrideEntry[],
    approvers: Readonly<Record<string, ApproverSpec>>,
): ApprovalRule[] {
    const seen = new Set<string>()
    const out: ApprovalRule[] = []
    for (const entry of overrides) {
        const toolId = entry.toolId.trim()
        if (toolId === '' || seen.has(toolId)) continue
        seen.add(toolId)
        const reason =
            entry.effect === 'approve'
                ? '这项操作已设为必须审核'
                : entry.effect === 'block'
                  ? '这项操作已被设为禁止'
                  : '这项操作已设为直接放行'
        out.push({
            ruleId: `local-override:${toolId}`,
            level: 'tenant',
            match: { layer: 'L1', asset: { kind: 'operation', id: toolId } },
            action: entry.effect,
            reason,
            displayReason: { zh: reason, en: reason },
            ...entry.effect === 'approve' && selfApproverOf(approvers) !== undefined
                ? { approver: selfApproverOf(approvers) }
                : {},
            mandatory: entry.effect === 'block',
        })
    }
    return out
}

/**
 * 本地策略的**一步取用**：读文件 → 编译成 `ApprovalPolicyDto`。
 *
 * 这是 P0-3 的单一调用点：backend 与 DSH 闸门都应只调它，别各自 `loadXxx + compile`。
 */
export function businessApprovalPolicy(
    options: { file?: string; refresh?: boolean } & CompileApprovalPolicyOptions = {},
): ApprovalPolicyDto {
    return compileApprovalPolicy(loadBusinessApprovalConfig({ ...options.file !== undefined ? { file: options.file } : {}, ...options.refresh !== undefined ? { refresh: options.refresh } : {} }), {
        ...options.revision !== undefined ? { revision: options.revision } : {},
        ...options.policyRevision !== undefined ? { policyRevision: options.policyRevision } : {},
        ...options.fetchedAt !== undefined ? { fetchedAt: options.fetchedAt } : {},
        ...options.overrides !== undefined ? { overrides: options.overrides } : {},
    })
}

/**
 * 内容哈希版本戳：同一份配置恒等，便于热更幂等与追溯。
 *
 * ★ 自定义档位**必须参与哈希**：否则用户改完某按钮的档位后 `policyRevision` 不变，
 * 目录热刷新会因为"版本没变"跳过重建 —— 表现就是"点了没生效"。
 */
function localPolicyRevision(config: BusinessApprovalConfig, overrides: readonly ApprovalOverrideEntry[] = []): string {
    const base = config.policyRevision !== undefined && config.policyRevision !== ''
        ? config.policyRevision
        : `local-policy-${hashString(JSON.stringify(config))}`
    if (overrides.length === 0) return base
    return `${base}+ov-${hashString(JSON.stringify(overrides))}`
}

/** 取 `approve` 的审核人：优先 `self`，其次第一个具名审核人；都没有 ⇒ fail-closed 由判定期兜。 */
function selfApproverOf(approvers: Readonly<Record<string, ApproverSpec>>): ApproverSpec | undefined {
    return approvers['self'] ?? Object.values(approvers)[0]
}

/** `defaults.<verb>` → 一条 L4 规则。
 *
 * ⚠️ **`risk` 不进 `match`**（2026-11-20 修正）：它只是"这一类操作的默认风险标注"，
 * 真正的风险等级由目录（`OperationDescriptor.risk`）给。若把 `defaults.<verb>.risk`
 * 当匹配条件，目录一侧（写类一律 `high`）与配置（`update: medium`）一漂移，
 * 规则就静默不命中 ⇒ 写操作**直接放行**（比"多建单"危险得多）。
 * 需要「只在高风险时审」这种按风险的细分，请写进 `rules`（L4 + `risk`），那是显式声明。
 */
function ruleOfVerb(
    verb: OperationVerb,
    entry: BusinessApprovalDefault,
    approvers: Readonly<Record<string, ApproverSpec>>,
): ApprovalRule {
    const spec = entry.approver !== undefined ? approvers[entry.approver] : undefined
    const action: ApprovalAction = entry.decision
    const reason = entry.reason ?? defaultReasonOf(verb, action)
    return {
        ruleId: `local-default-${verb}`,
        level: 'platform',
        match: {
            layer: 'L4',
            verb: [verb],
        },
        action,
        reason,
        displayReason: { zh: reason, en: `This ${verb} operation requires approval before it runs` },
        ...action === 'approve' && spec !== undefined ? { approver: spec } : {},
        mandatory: false,
    }
}

/** 内置文案（配置未给 `reason` 时用）。 */
function defaultReasonOf(verb: OperationVerb, action: ApprovalAction): string {
    const label: Partial<Record<OperationVerb, string>> = {
        create: '新增',
        update: '修改',
        delete: '删除',
        export: '导出',
        approve: '审批',
        exec: '执行',
        query: '读取',
    }
    const name = label[verb] ?? verb
    if (action === 'block') return `${name}操作已被策略禁止`
    if (action === 'approve') return `${name}操作需要审核后才能执行`
    return `${name}操作可直接执行`
}

/** `identity` 归一：`PermissionScope` 三个必填项非空。 */
function normalizeIdentity(raw: unknown): PermissionScope | null {
    if (!isRecord(raw)) return null
    const merchantId = trimmed(raw.merchantId) ?? trimmed(raw.tenantId) // `tenantId` 是旧写法容错
    const departmentId = trimmed(raw.departmentId)
    const userId = trimmed(raw.userId)
    if (merchantId === undefined || departmentId === undefined || userId === undefined) return null
    const departmentPath = stringArray(raw.departmentPath)
    const roles = stringArray(raw.roles)
    const teamIds = stringArray(raw.teamIds)
    const userName = trimmed(raw.userName)
    return {
        merchantId,
        departmentId,
        ...departmentPath !== undefined ? { departmentPath } : {},
        userId,
        ...userName !== undefined ? { userName } : {},
        ...roles !== undefined ? { roles } : {},
        ...teamIds !== undefined ? { teamIds } : {},
    }
}

/** `approvers` 归一：`resolve` / `timeout` 必填、`onTimeout` 恒 `reject`。 */
function normalizeApprovers(raw: unknown): Readonly<Record<string, ApproverSpec>> | null {
    if (!isRecord(raw)) return null
    const out: Record<string, ApproverSpec> = {}
    for (const [name, value] of Object.entries(raw)) {
        if (!isRecord(value)) continue
        const resolve = trimmed(value.resolve)
        const timeout = trimmed(value.timeout)
        if (resolve === undefined || timeout === undefined) continue
        const escalate = normalizeEscalate(value.escalate)
        const fallback = trimmed(value.fallback)
        out[name] = {
            resolve,
            ...fallback !== undefined ? { fallback } : {},
            ...escalate !== undefined ? { escalate } : {},
            timeout,
            onTimeout: 'reject',
        }
    }
    return out
}

function normalizeEscalate(raw: unknown): { after: string; to: string } | undefined {
    if (!isRecord(raw)) return undefined
    const after = trimmed(raw.after)
    const to = trimmed(raw.to)
    return after !== undefined && to !== undefined ? { after, to } : undefined
}

/** `defaults` 归一：键按 verb 归并（含同义词），`approve` 必须指向已知审核人。 */
function normalizeDefaults(
    raw: unknown,
    approvers: Readonly<Record<string, ApproverSpec>>,
): Readonly<Partial<Record<OperationVerb, BusinessApprovalDefault>>> | null {
    if (!isRecord(raw)) return null
    const out: Partial<Record<OperationVerb, BusinessApprovalDefault>> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (!isRecord(value)) return null
        const verb = toVerb(key)
        if (verb === undefined) continue // 不认识的键忽略（多键不致命）
        const decision = value.decision
        if (decision !== 'pass' && decision !== 'approve' && decision !== 'block') return null
        const risk = value.risk
        if (risk !== undefined && risk !== 'low' && risk !== 'medium' && risk !== 'high') return null
        const approver = trimmed(value.approver)
        if (decision === 'approve' && (approver === undefined || approvers[approver] === undefined)) {
            // 写了 approve 却解析不出审核人 ⇒ 建单必 fail-closed；整份降级比"收下再崩"可预期
            return null
        }
        const reason = trimmed(value.reason)
        out[verb] = {
            decision,
            ...approver !== undefined ? { approver } : {},
            ...risk !== undefined ? { risk } : {},
            ...reason !== undefined ? { reason } : {},
        }
    }
    return out
}

/** `rules` 归一：`approver` 支持「名字」或内联 `ApproverSpec`。 */
function normalizeRules(
    raw: unknown,
    approvers: Readonly<Record<string, ApproverSpec>>,
): readonly ApprovalRule[] | null {
    if (raw === undefined) return []
    if (!Array.isArray(raw)) return null
    const out: ApprovalRule[] = []
    for (const item of raw) {
        if (!isRecord(item)) return null
        const ruleId = trimmed(item.ruleId)
        const level = item.level
        const action = item.action
        const match = item.match
        const reason = trimmed(item.reason)
        if (ruleId === undefined || reason === undefined) return null
        if (level !== 'platform' && level !== 'tenant' && level !== 'department' && level !== 'user-exception') return null
        if (action !== 'pass' && action !== 'approve' && action !== 'redact' && action !== 'limit' && action !== 'block') return null
        const normalizedMatch = normalizeMatch(match)
        if (normalizedMatch === null) return null
        const approver = normalizeRuleApprover(item.approver, approvers)
        if (action === 'approve' && approver === undefined) return null
        out.push({
            ruleId,
            level: level as ApprovalRuleLevel,
            match: normalizedMatch,
            action,
            reason,
            ...isRecord(item.displayReason)
                ? { displayReason: item.displayReason as unknown as ApprovalRule['displayReason'] }
                : {},
            ...isRecord(item.options) ? { options: item.options as unknown as ApprovalRule['options'] } : {},
            ...approver !== undefined ? { approver } : {},
            ...typeof item.mandatory === 'boolean' ? { mandatory: item.mandatory } : {},
        })
    }
    return out
}

function normalizeMatch(raw: unknown): ApprovalMatch | null {
    if (!isRecord(raw)) return null
    if (raw.layer !== 'L1' && raw.layer !== 'L2' && raw.layer !== 'L3' && raw.layer !== 'L4') return null
    const match: ApprovalMatch = { layer: raw.layer }
    if (isRecord(raw.asset)) {
        const kind = raw.asset.kind
        const id = trimmed(raw.asset.id)
        if (typeof kind !== 'string' || !AUTHORIZED_ASSET_KINDS.includes(kind as AuthorizedAssetKind) || id === undefined) {
            return null
        }
        return { ...match, asset: { kind: kind as AuthorizedAssetKind, id } }
    }
    const action = trimmed(raw.action)
    const params = isRecord(raw.params) ? raw.params as unknown as ApprovalMatch['params'] : undefined
    const verb = stringArray(raw.verb)?.flatMap((v): OperationVerb[] => {
        const mapped = toVerb(v)
        return mapped === undefined ? [] : [mapped]
    })
    const risk = stringArray(raw.risk)?.filter((r): r is RiskLevel => r === 'low' || r === 'medium' || r === 'high')
    const sensitiveFields = stringArray(raw.sensitiveFields)
    return {
        ...match,
        ...action !== undefined ? { action } : {},
        ...params !== undefined ? { params } : {},
        ...verb !== undefined ? { verb } : {},
        ...risk !== undefined ? { risk } : {},
        ...sensitiveFields !== undefined ? { sensitiveFields } : {},
    }
}

function normalizeRuleApprover(
    raw: unknown,
    approvers: Readonly<Record<string, ApproverSpec>>,
): ApproverSpec | undefined {
    if (raw === undefined) return undefined
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name !== '') return approvers[name]
    if (!isRecord(raw)) return undefined
    const resolve = trimmed(raw.resolve)
    const timeout = trimmed(raw.timeout)
    if (resolve === undefined || timeout === undefined) return undefined
    const fallback = trimmed(raw.fallback)
    const escalate = normalizeEscalate(raw.escalate)
    return {
        resolve,
        ...fallback !== undefined ? { fallback } : {},
        ...escalate !== undefined ? { escalate } : {},
        timeout,
        onTimeout: 'reject',
    }
}

function normalizeFallback(raw: unknown): 'pass' | 'approve' | 'block' {
    const v = isRecord(raw) ? raw.unlistedWriteLike : undefined
    return v === 'pass' || v === 'block' ? v : 'approve'
}

function normalizeNotify(raw: unknown): { notify?: { channels: readonly string[]; remindAfter?: string } } {
    if (!isRecord(raw)) return {}
    const channels = stringArray(raw.channels)
    if (channels === undefined) return {}
    const remindAfter = trimmed(raw.remindAfter)
    return { notify: { channels, ...remindAfter !== undefined ? { remindAfter } : {} } }
}

/** 配置键 → 契约 verb（含同义词；不认识 ⇒ `undefined`）。 */
function toVerb(key: string): OperationVerb | undefined {
    const v = key.trim().toLowerCase()
    if (v in VERB_ALIASES) return VERB_ALIASES[v]
    return (OPERATION_VERBS as readonly string[]).includes(v) ? (v as OperationVerb) : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function trimmed(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function stringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined
    const out = value.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    return out.length > 0 ? out : undefined
}

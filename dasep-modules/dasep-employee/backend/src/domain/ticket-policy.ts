/**
 * 工单调度层 Policy 端口适配器 —— ticket-core 的 `Policy` 在 DASEP 语境下的落地实现。
 *
 * ## 它回答的唯一问题
 *
 * 「这条事件（Trigger）**能不能**起一个工单，**凭什么**（explicit 指派 / inferred 推断）」。
 * 它**不**回答「这个员工有没有权限做这件事」——那是 `capabilityAllowlist` + 沙箱档 + 审批中心的事，
 * 两者是**叠加**关系（见 docs/super-agent-integration-plan.md §3）。把两件事混在一起，
 * 就会退回「授权依附会话、工单转派后凭据丢失」的老问题。
 *
 * ## 三个上游契约（照 docs/002 原文实现，不自己发明）
 *
 * 1. **强度**：名单内真人**点名** → `explicit`；名单内真人在**已有工单的话题上追问** → 也是 `explicit`；
 *    其余可接的（名单内未点名、名单外、机器人）→ `inferred`。`explicit` 在下表所有位置优先。
 * 2. **准入表**：每个来源一张行，三格（名单内未点名 / 名单外点名 / 名单外未点名），
 *    每格只能给 `explicit` / `inferred` / `ignore`。**未点名的格子只在「收全量消息」的来源上有效**
 *    （IM 群只收 @ 消息 → 那两格根本不会命中）。
 * 3. **接单模式**：`off` = inferred 一律不接；`observe`（默认）= 照样评估但只记「本可接」；
 *    `auto` = 评估通过就接。`explicit` 在三种模式下都接。
 *
 * ## 本实现的两个 DASEP 特有决定
 *
 * - **缺行 = 不接**（fail-closed）：来源没配准入行 ⇒ 一律 `sourceNotConfigured`。新接一个外部系统
 *   必须显式配一行，避免「随手加的 webhook 就能让所有员工干活」。
 * - **员工不在岗 ⇒ 不接**：离职/停用的员工既不能起新工单，也不能给已结束工单续命（`revalidate` 返回 false）。
 *   上游没有这个概念（它的 Worker 是会话），这是 DASEP 的组织语义。
 *
 * ## 为什么是纯函数
 *
 * 上游 `Policy` 全部同步（引擎在同步工作单元里调它），而 DASEP 的员工/团队读取是异步的。
 * 所以这里只吃一个**事实快照**（`TicketPolicyFacts`）：调用方先 `await` 把事实读齐，
 * 再 `buildTicketPolicy(facts)` 造出一个 sync 的 Policy。快照一次性使用、用完即弃，
 * 天然满足「Mandate 记录的是接受那一刻的策略」。
 */
import type {
    AcceptMode,
    AdmissionCell,
    GateResult,
    Mandate,
    MandateBasis,
    Policy,
    Strength,
    Thread,
    Ticket,
    Trigger,
} from './ticket-core/index.ts'

/* ── 事实快照 ──────────────────────────────────────────────────────────── */

/** 准入表的一格：这条消息在这个位置算什么。 */
export type AdmissionChoice = 'explicit' | 'inferred' | 'ignore'

/**
 * 一个来源（Source）的准入行。
 *
 * `receiveAll` 是这套模型里最容易搞错的一格：IM 群默认**只收**点名消息，
 * 那「未点名」两格永远不会命中；只有「全部消息」的群、或没有发信人的 webhook
 * （MES 告警、CI 结果）才谈得上未点名消息。
 */
export interface TicketAdmissionRow {
    /** 该来源是否接收全部消息（false = 只收点名）。webhook 类带 true（无发信人 → 只有第三格有效）。 */
    readonly receiveAll: boolean
    /** 名单内、未点名（默认 inferred —— 群里自己人说话算「顺手指派」）。 */
    readonly listedUnaddressed: Exclude<AdmissionChoice, 'explicit'>
    /** 名单外、点名（默认 ignore —— 陌生人必须先入群/绑定，不能直接起活）。 */
    readonly unlistedAddressed: AdmissionChoice
    /** 名单外、未点名（默认 ignore；webhook 类才设 inferred）。 */
    readonly unlistedUnaddressed: Exclude<AdmissionChoice, 'explicit'>
}

/** 一个来源的发信人名单。 */
export interface TicketMembership {
    /** 名单内真人（群成员里的 userId）。 */
    readonly humans: readonly string[]
    /** 名单内机器人 / 系统来源（MES、ERP、CI 这类机器 id）：最多只能产生 inferred，永不算 explicit。 */
    readonly bots: readonly string[]
}

/** 员工侧事实：只取「还在不在岗」，权限不在这里判断。 */
export interface TicketEmployeeFacts {
    readonly id: string
    readonly name: string
    /** false = 停用/离职 ⇒ 不起新活，也不给已结束的工单续命。 */
    readonly active: boolean
}

/**
 * 造一个 Policy 所需的全部事实。
 *
 * ⚠️ 这里**不放** `paused` 之外的任何时间/随机值 —— 同一个快照必须永远算出同一个 `version`，
 * 否则每次重启都会把所有 Eval 判成 `policyChanged` 重排队。
 */
export interface TicketPolicyFacts {
    /** 调度总闸：暂停时不起新工单（已结束工单的续命也不发生）。改它**不改** version（临时开关不该掀翻全表）。 */
    readonly paused: boolean
    /** 推断式接单的模式（explicit 不受影响）。 */
    readonly acceptMode: AcceptMode
    /** 已启用的工单规则名（= 哪些类干扰动自动接）。空 = 任何 inferred 都接不了。 */
    readonly enabledRules: readonly string[]
    /** 评估超时（ms）：候选投递到评估会话后开始计时，超时记 unavailable 并重排。 */
    readonly evalTimeoutMs: number
    readonly employee: TicketEmployeeFacts
    /** 来源 key（如 `im` / `webhook:mes` / `ui`）→ 准入行。**缺行 = 不接**。 */
    readonly sources: Readonly<Record<string, TicketAdmissionRow>>
    /** 来源 key → 发信人名单；缺省视为空名单（谁都算名单外）。 */
    readonly membership: Readonly<Record<string, TicketMembership>>
    /** 覆盖算出来的版本号（只在测试里用；生产一律走 `computeTicketPolicyVersion`）。 */
    readonly version?: string
}

const EMPTY_MEMBERSHIP: TicketMembership = { humans: [], bots: [] }

/** 强度排序：explicit 高于 inferred（重校验用它判「至少还有原来的强度」）。 */
const STRENGTH_RANK: Record<Strength, number> = { inferred: 0, explicit: 1 }

/** 接单模式排序：越靠前越窄（团队/员工两处配置取最窄）。 */
const ACCEPT_RANK: Record<AcceptMode, number> = { off: 0, observe: 1, auto: 2 }

/* ── 纯函数工具 ────────────────────────────────────────────────────────── */

/** 取最窄的接单模式（`undefined` 不参与比较；全空 → 兜底 `observe`，与上游默认一致）。 */
export function narrowestAcceptMode(candidates: readonly (AcceptMode | undefined)[]): AcceptMode {
    let narrowest: AcceptMode = 'observe'
    let first = true
    for (const candidate of candidates) {
        if (candidate === undefined) continue
        if (first) {
            narrowest = candidate
            first = false
            continue
        }
        if (ACCEPT_RANK[candidate] < ACCEPT_RANK[narrowest]) narrowest = candidate
    }
    return narrowest
}

/** 库里/配置里的脏值 → 合法模式（脏值一律当 `undefined`，由调用方兜底）。 */
export function asAcceptMode(value: unknown): AcceptMode | undefined {
    return value === 'off' || value === 'observe' || value === 'auto' ? value : undefined
}

/**
 * 取某个来源的准入行：先精确匹配，再退回**家族默认**（`webhook:mes` → `webhook`）。
 *
 * 为什么需要家族回退：接一个新外部系统时人多半只写 `webhook` 一行通配，
 * 要求每个 `webhook:xxx` 都配一行会让「加个新告警源」变成阻塞动作；而**完全没有**
 * 对应行时仍然不接（fail-closed）——所以回退只到家族那一级，不会退到「任意来源」。
 */
export function resolveAdmissionRow(
    source: string,
    table: Readonly<Record<string, TicketAdmissionRow>>,
): TicketAdmissionRow | undefined {
    const exact = table[source]
    if (exact !== undefined) return exact
    const family = source.split(':')[0]
    return family === source ? undefined : table[family]
}

/**
 * 算策略版本号。
 *
 * 只把**会改变判定结果**的事实纳入：接单模式、启用规则、各来源准入行、员工在岗。
 * **不含** `paused`（临时开关不该把所有 Eval 掀翻重排）、**不含** `evalTimeoutMs`
 * （只影响新 Eval 的截止时间）、**不含**成员名单（名单变化由 `revalidate` 在续命时兜住，
 * 若纳入则「群里加个人」就会导致所有进行中的 Eval 重排）。
 *
 * 上游在 `eval.decide` 里自己比 version（evals.ts:284），所以这个字符串必须是**稳定的**：
 * 同样的配置算出同样的值，跨进程重启不变。
 */
export function computeTicketPolicyVersion(facts: TicketPolicyFacts): string {
    const canonical = {
        v: 1,
        acceptMode: facts.acceptMode,
        rules: [...facts.enabledRules].sort(),
        employee: { id: facts.employee.id, active: facts.employee.active },
        sources: Object.keys(facts.sources)
            .sort()
            .map((key) => {
                const row = facts.sources[key]!
                return [key, row.receiveAll, row.listedUnaddressed, row.unlistedAddressed, row.unlistedUnaddressed]
            }),
    }
    return `ticket-policy:v1:${fnv1a(JSON.stringify(canonical))}`
}

/** 32 位 FNV-1a（够用：只做人可读的版本标识，不是安全哈希）。 */
function fnv1a(text: string): string {
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(36)
}

/** 这条 Mandate 记录的规则是否仍全部启用、且至少命中一条（inferred 续命的前提）。 */
function inferredStillAllowed(facts: TicketPolicyFacts, rules: readonly string[] | undefined): boolean {
    if (facts.acceptMode !== 'auto') return false
    if (rules === undefined || rules.length === 0) return false
    return rules.every((rule) => facts.enabledRules.includes(rule))
}

/* ── 适配器本体 ────────────────────────────────────────────────────────── */

/**
 * 由事实快照造一个 sync 的 `Policy`。
 *
 * 一个 Policy 实例服务**一个员工在一个来源上下文里的判定**；不要在多个员工之间复用
 * （员工在岗状态、来源名单都不同）。版本号相同的快照可以互换，语义等价。
 */
export function buildTicketPolicy(facts: TicketPolicyFacts): Policy {
    const version = facts.version ?? computeTicketPolicyVersion(facts)

    /** 该来源的准入行；缺行（含家族回退）→ undefined（= fail-closed 不接）。 */
    const rowOf = (source: string): TicketAdmissionRow | undefined => resolveAdmissionRow(source, facts.sources)
    const listOf = (source: string): TicketMembership => facts.membership[source] ?? EMPTY_MEMBERSHIP

    /**
     * inferred 的公共出口：还要过接单模式，并把**当时**的模式写进 basis。
     *
     * `observation.mode` 不是装饰：`observe` 与 `auto` 产生的 Mandate 强度相同（都是 inferred），
     * 事后只有这个字段能说清「当时是只观察，还是真能自动接活」。审计/复盘全靠它。
     */
    const inferredGate = (basis: MandateBasis, row: string): GateResult => {
        if (facts.acceptMode === 'off') return { admissible: false, reason: 'acceptOff' }
        return {
            admissible: true,
            strength: 'inferred',
            basis: { ...basis, row, observation: { mode: facts.acceptMode } } as MandateBasis,
        }
    }

    /**
     * 按今天的表判一格。
     * 返回今天的强度（`undefined` = 今天这格是 ignore）。
     */
    const cellStrength = (
        row: TicketAdmissionRow,
        listed: boolean,
        addressed: 'mention' | 'direct' | undefined,
    ): { strength: Strength; cell: AdmissionCell } | undefined => {
        // 未点名的格子只在收全量消息的来源上有效。
        if (addressed === undefined && !row.receiveAll) return undefined
        if (listed && addressed !== undefined) return { strength: 'explicit', cell: 'unlistedAddressed' }
        if (listed) {
            return row.listedUnaddressed === 'ignore' ? undefined : { strength: 'inferred', cell: 'listedUnaddressed' }
        }
        if (addressed !== undefined) {
            if (row.unlistedAddressed === 'ignore') return undefined
            return { strength: row.unlistedAddressed === 'explicit' ? 'explicit' : 'inferred', cell: 'unlistedAddressed' }
        }
        return row.unlistedUnaddressed === 'ignore' ? undefined : { strength: 'inferred', cell: 'unlistedUnaddressed' }
    }

    return {
        version,
        paused: facts.paused,

        /**
         * 判定一条 Trigger 能不能起活。
         *
         * 顺序有意义：先看总闸和在岗（与消息内容无关的全局条件），再看来源是否配置，
         * 最后才按「机器人 / 真人」「名单内外」「点没点名」分格。任何一步不确定就**不接**。
         */
        gate(trigger: Trigger, thread: Thread, tickets: readonly Ticket[]): GateResult {
            if (facts.paused) return { admissible: false, reason: 'paused' }
            if (!facts.employee.active) return { admissible: false, reason: 'employeeInactive' }
            const source = trigger.source
            const row = rowOf(source)
            if (row === undefined) return { admissible: false, reason: 'sourceNotConfigured' }
            const list = listOf(source)
            const sender = trigger.actor.id
            const addressed = trigger.addressed
            const received = { source, row: thread.key, sender }

            // 机器人 / 系统来源：永远最多 inferred，且必须点名或在收全量消息的来源里。
            if (list.bots.includes(sender)) {
                if (addressed === undefined && !row.receiveAll) return { admissible: false, reason: 'botUnaddressed' }
                return inferredGate({ via: 'bot', observation: { mode: facts.acceptMode }, ...(addressed ? { addressed } : {}), ...received }, thread.key)
            }

            const listed = list.humans.includes(sender)

            // 名单内真人点名 → explicit（三种接单模式都接）。
            if (listed && addressed !== undefined) {
                return { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed, ...received } }
            }
            // 名单内真人在这条话题**已有工单**时没点名说话 → 也算 explicit（顺手补充要求）。
            if (listed && tickets.length > 0) {
                return { admissible: true, strength: 'explicit', basis: { via: 'followup', ...received } }
            }

            const cell = cellStrength(row, listed, addressed)
            if (cell === undefined) {
                return { admissible: false, reason: listed ? 'cellIgnored' : addressed !== undefined ? 'senderNotListed' : 'cellIgnored' }
            }
            const basis: MandateBasis = {
                via: 'admission',
                cell: cell.cell,
                ...(addressed ? { addressed } : {}),
                ...received,
            }
            if (cell.strength === 'explicit') return { admissible: true, strength: 'explicit', basis }
            return inferredGate(basis, thread.key)
        },

        /**
         * 续命前重校验（已结束的工单收到人的消息、准备恢复时调用）。
         *
         * 上游口径（docs/002「Revalidation before resume」）：
         * - `followup`（真人追问派生）→ 直接过；
         * - `addressed` / `listed`（老格式）→ 发信人必须仍在名单；
         * - `admission` → 按**今天的表**重算该格，强度不得低于原强度；名单被移除的人会让原 Mandate 失效；
         * - `bot` → 机器人仍在 bot 名单；
         * - 凡是 inferred 来源的，今天必须仍是 `auto` 且命中规则全部启用。
         *
         * 另外 DASEP 加一条：员工不在岗 → 一律失效（离职的人不能让工单继续跑）。
         */
        revalidate(mandate: Mandate): boolean {
            if (!facts.employee.active) return false
            const basis = mandate.basis
            const source = basis.source ?? mandate.actor.source
            const row = rowOf(source)
            if (row === undefined) return false
            const list = listOf(source)
            const sender = basis.sender ?? mandate.actor.id

            const atLeast = (today: Strength | undefined): boolean =>
                today !== undefined && STRENGTH_RANK[today] >= STRENGTH_RANK[mandate.strength]

            switch (basis.via) {
                case 'followup':
                    return true
                case 'addressed':
                case 'listed': {
                    if (!list.humans.includes(sender)) return false
                    if (mandate.strength === 'explicit') return true
                    return inferredStillAllowed(facts, basis.rules)
                }
                case 'admission': {
                    const listed = list.humans.includes(sender)
                    const today = cellStrength(row, listed, basis.addressed)
                    if (today === undefined || !atLeast(today.strength)) return false
                    if (mandate.strength === 'explicit') return true
                    return inferredStillAllowed(facts, basis.rules)
                }
                case 'bot': {
                    if (!list.bots.includes(sender)) return false
                    return inferredStillAllowed(facts, basis.rules)
                }
                default:
                    // 未知 basis（上游新增了 via 而我们没跟上）→ 不认，要求重新接单。
                    return false
            }
        },

        /**
         * 推断式接单是否还成立：`auto` + 至少命中一条规则 + 命中的规则全部仍启用。
         *
         * ⚠️ `observe` 模式下这里必须返回 false —— 否则 observe 就等于 auto 了。
         * observe 的「只记录不接」由上层路由在发 `accept` 前翻译成 `ignore`（记 `would accept`），
         * 不是靠这里放行。
         */
        admitsInferred(rules: readonly string[]): boolean {
            return inferredStillAllowed(facts, rules)
        },

        evalTimeoutMs: facts.evalTimeoutMs,
    }
}

/* ── 默认值（fail-closed） ──────────────────────────────────────────────── */

/**
 * 内置来源的准入默认值。
 *
 * - `ui`：前端手动建单。人在界面上明说要干这件事 → 点名口径（`addressed: 'direct'`），
 *   名单外点名给 `explicit`（管理员在界面上建单不该被拦），未点名不给活（界面上没有「悄悄建单」这种动作）。
 * - `im`：群聊/单聊消息。默认**只收点名**（`receiveAll: false`）—— DASEP 的群聊链只有被 @ 或被喊名字
 *   才进唤醒链路。名单外点名给 `inferred` 而不是 `ignore`：DASEP 的群聊本来允许群成员直接 @ 员工派活，
 *   而「谁算群成员」以团队花名册为准、可能比 IM 侧晚一步；判成 `ignore` 会让「新同事刚入群 @ 一句」
 *   静默无反应。给 `inferred` 则由接单模式（默认 observe）兜住，不会绕过审批口径。
 * - `chat`：**DASEP 团队聊天室**（第 7 步加）。语义与 `im` 相同（只收点名、名单外点名给 inferred），
 *   但必须是独立一行而不是复用 `im`：两者的**名单来源不同**（`chat` 是团队花名册里的 `user:<uuid>`，
 *   `im` 是外部平台身份经 `dasep_im_user` 映射后的 `user:<uuid>`），混用会让 `revalidate` 拿错名单 ——
 *   表现为「群里还有这个人、工单却说授权失效」。
 * - `webhook`：外部系统推送（MES/ERP/CI）。没有发信人 ⇒ 只有第三格有效；默认 `inferred`
 *   （告警本身不是「人指派」，要不要自动接由接单模式 + 规则决定）。
 */
export const DEFAULT_TICKET_ADMISSION: Readonly<Record<string, TicketAdmissionRow>> = {
    ui: { receiveAll: false, listedUnaddressed: 'ignore', unlistedAddressed: 'explicit', unlistedUnaddressed: 'ignore' },
    im: { receiveAll: false, listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'ignore' },
    chat: { receiveAll: false, listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'ignore' },
    webhook: { receiveAll: true, listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'inferred' },
}

/** 默认评估超时：2 分钟（评估只是一次模型判定，不该比一轮对话还久）。 */
export const DEFAULT_TICKET_EVAL_TIMEOUT_MS = 120_000

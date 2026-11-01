/**
 * 数字员工模块全局设置（共享层，纯类型 + 纯函数，**零 import**）。
 *
 * ## 真源与默认值口径
 *
 * - 落盘 = `~/.dasep/dasep-desktop/config.yml` 的 `employeeModule` 键（与其他设置同一条
 *   `dasep-config` 桥、同一个文件；写路径经 dasep-storage `patchDesktopConfig` 校验，
 *   该键的 schema 条目在 `dasep-storage/src/config/desktop-config.ts`，default `{}`）。
 * - **代码级默认值全部集中在本文件**（`DEFAULT_EMPLOYEE_MODULE_SETTINGS`）——storage 不背
 *   员工默认值（可选模块自包含铁律），读取方一律「配置值优先、缺失/非法回落默认」。
 * - 本文件被两边共用（表单回填 + 模块后端实际消费）：
 *     - 前端设置页 `frontend/workspaces/employee-settings` 经 `@domain` alias 取；
 *     - 模块后端 `employee-settings-store.ts` 读文件后经 `parseEmployeeModuleSettings` 合并。
 *   任何默认值改动只改这里，两个消费点自动一致。
 *
 * ## 命名口径
 *
 * 时长字段一律用「语义单位 + 数值」（分钟/秒），不存毫秒 —— config.yml 里人可读可手改；
 * 消费方换算成 ms。取值越界/类型不符 → 逐字段回落默认（绝不抛错：设置读失败不能拖垮模块）。
 */

/* ── 分组接口 ─────────────────────────────────────────────────────────────── */

/** 任务派发：审核开关 + Lead 意图链 + 派单上限。 */
export interface EmployeeAssignSettings {
    /**
     * 派单前人工审核开关（2026-10-30 新增配置位）：true = Lead 拆分出的任务**先挂起等
     * 真人确认，再分配给执行员工**。注意：审核流程（任务板审核区 + pending_review 状态）
     * 落地前本开关只落库不生效 —— 先把配置位占住，流程实现后无需再动 schema。
     */
    assignReviewEnabled: boolean
    /** 审核超时动作：auto-approve=自动放行；reject=拒绝并通知；escalate=转真人升级。 */
    reviewTimeoutAction: 'auto-approve' | 'reject' | 'escalate'
    /** 审核超时时长（分钟）。 */
    reviewTimeoutMinutes: number
    /** Lead 单次 task_assign 派单上限（条；防一次调用把任务板刷满）。 */
    maxItemsPerCall: number
    /** Lead 意图未判定的兜底超时（秒；超时以 Lead 身份回聊天室并置终态）。 */
    intentAwaitingTimeoutSeconds: number
    /** Lead 意图消费重试上限（次；超过置 failed 毒丸隔离）。 */
    intentMaxAttempts: number
    /** 意图花名册范围：team-and-all=团队成员∪全库在职员工；team-only=仅本团队成员。 */
    intentRosterMode: 'team-and-all' | 'team-only'
    /**
     * F6（2026-10-31）意图合并窗口（秒；0 = 关闭合并）。
     *
     * 真人在群里连发 3 条短消息，原本会生成 3 条意图 → Lead 被刷屏、重复判定浪费轮次。
     * 窗口内且 Lead **尚未回复**（意图仍是 awaiting）时，新消息并入同一条意图（原文追加），
     * 只投喂不新建；Lead 已回复或超出窗口则照常新建。
     */
    intentMergeWindowSeconds: number
    /** 目标文本拆分的「长单段不拆」阈值（字）。 */
    goalSplitMaxChars: number
}

/** SLA 看门狗（巡检器每轮读取）。 */
export interface EmployeeSlaSettings {
    /** 产出停滞阈值（分钟）：超过 → stale 催办。 */
    outputStallMinutes: number
    /** 进度停滞阈值（分钟）：超过 → stale 催办。 */
    progressStallMinutes: number
    /** 升级阈值（分钟）：超过 → overdue。 */
    escalateMinutes: number
    /** 总时限（分钟）：进入执行起超过 → overdue。 */
    deadlineMinutes: number
    /** overdue 自动回收开关：true=自动 release 退回待认领并通知 Lead；false=只催办不动任务。 */
    autoRecycle: boolean
    /**
     * F5（2026-10-31）回收冷却（分钟）：任务被 SLA 回收后，**原负责人**在该窗口内不得再次认领
     * 同一任务。否则「认领 → 超时 → 回收 → 立刻又认领」会死循环，看门狗形同虚设。0 = 不冷却。
     */
    reclaimCooldownMinutes: number
    /**
     * F5 回收次数上限（次）：同一任务被回收这么多次 → 置死信（dead_letter=1）并通知 Lead 升级人工，
     * 不再自动重派。0 = 不设上限（只冷却不升级）。
     */
    maxReclaims: number
}

/** 容错闭环 + 审批。 */
export interface EmployeeFaultSettings {
    /** 瞬态失败自动重试上限（次；达到即转死信等人工）。 */
    maxRetries: number
    /** Lead 代批授权开关：false=员工授权一律等真人（Lead 的 approval_decide 全拒）。 */
    leadProxyEnabled: boolean
    /**
     * 员工授权请求存活时长（分钟；headless 会话语义）。⚠️ 该值最终由 vendor 侧
     * markHeadlessSession 消费，本配置先落库，接线后生效。
     */
    approvalTimeoutMinutes: number
}

/** 选人匹配打分（MATCH_WEIGHTS / LOAD_FULL 的可配版；权重不求和为 1 时按原样生效）。 */
export interface EmployeeMatchSettings {
    /** 语义标签命中率权重。 */
    weightTags: number
    /** 职责/人设关键词权重。 */
    weightKeyword: number
    /** 负载权重。 */
    weightLoad: number
    /** 近期成功率权重。 */
    weightSuccess: number
    /** 负载满分基准（在办任务数 ≥ 该值 → 负载项 0 分）。 */
    loadFull: number
}

/** 会议默认策略（创建会议未显式传 policy 时的缺省）。 */
export interface EmployeeMeetingSettings {
    /** 轮次上限。 */
    maxRounds: number
    /** 共识所需最少「同意/无异议」人数。 */
    minAgree: number
    /** 是否允许表决。 */
    allowVote: boolean
}

/**
 * 资源目录（2026-11-01）—— 数字员工**文件类数据**的根目录。
 *
 * 口径（用户原话）：「默认不设置走 .dasep 目录；如果设置，所有数字员工的文件、产物、
 * 长期记忆、默认工作目录等文件（不包括 DSH 内部的目录），**保持目录结构不变**，
 * 统一保存到设置的目录；历史数据不用处理」。
 *
 * 即：本字段 = 替换 `~/.dasep` 这个**基座**，其下两棵子树结构与名字都不变：
 * ```
 * <resourceRoot>/employee/employees/<employeeId>/SELF.md     个人长期记忆
 * <resourceRoot>/employee/teams/<teamId>/TEAM.md 等          团队长期记忆
 * <resourceRoot>/workspaces/team-<slug>/…                    团队/任务工作目录与产物
 * <resourceRoot>/workspaces/employee-<uuid>/…                员工单聊工作目录
 * ```
 * 空串 = 不设置 → `~/.dasep`（与 DSH profile/storage 同根，行为与改装前完全一致）。
 *
 * ⚠️ 边界：**只管文件**。任务板/花名册/会话映射等结构化数据仍在应用业务库
 * `~/.dasep/storage/dasep.db`（与 dasep_skill / dasep_automation 共用同一个库，
 * 不随本项迁移）；DSH 自己的 `~/.dasep/dsh`（profile / session 文件）同理不动。
 * 历史数据不迁移：切了目录后只有**新产生**的文件落到新根，旧目录原样留在原处。
 */
export interface EmployeeStorageSettings {
    /** 资源根目录（绝对路径）；空串 = 使用默认 `~/.dasep`。 */
    resourceRoot: string
}

/**
 * 工单调度（T1，2026-11-01）—— 事件工单层的自治开关与准入表。
 *
 * ⚠️ 这一组**只管「能不能起一个工单」**（谁有权让员工开始干活），
 * 不管「这个员工能做什么」（那是 `capabilityAllowlist` + 沙箱档 + 审批中心）。
 * 两者是叠加关系：Mandate 决定「接不接、自动到哪一步」，业务权限决定「每一步能不能执行」。
 *
 * 默认全保守：`observe` + 空规则 = 一条 inferred 都接不了；要开自动接单必须同时
 * 配 `acceptMode: auto` 与 `enabledRules`。这与「还没配就先别让它自己动」的直觉一致。
 */
export interface EmployeeTicketSettings {
    /** 调度总闸：true = 不再起新工单（已结束工单的续命也停）。临时开关，**不影响**已建工单的授权凭据。 */
    paused: boolean
    /**
     * 推断式接单模式（`explicit` 指派不受影响，三种模式都接）：
     * `off` 一概不接；`observe` 照样评估但只记「本可接」（默认，用来观察误报率）；`auto` 评估通过就接。
     */
    acceptMode: 'off' | 'observe' | 'auto'
    /**
     * 按员工覆盖接单模式（键 = employeeId）。缺省 = 用模块默认；与团队档取**更窄**。
     *
     * 过渡实现：员工表单还没有这个字段，先用配置位承载「每个人单独设置」的需求；
     * 等员工编辑页加上「自治档」再换成表列（届时只改读取侧，判定逻辑不动）。
     */
    byEmployee: Record<string, 'off' | 'observe' | 'auto'>
    /**
     * 已启用的工单规则名（哪些类干扰动自动接，如 `mes-alarm` / `customer-ticket`）。
     * **空 = 任何 inferred 都接不了**——主动接活必须有明确命中的规则。
     */
    enabledRules: string[]
    /** 评估超时（秒）：候选投递到评估会话后开始计时，超时记 unavailable 并重排。 */
    evalTimeoutSeconds: number
    /**
     * 各来源准入行覆盖（键 = 来源 key，如 `im` / `webhook:mes` / `ui`）。
     * 缺省走内置默认表；**来源没配行 = 该来源一律不接**（fail-closed）。
     */
    sources: Record<string, EmployeeTicketAdmissionRow>
}

/** 准入行（配置形状；与 `domain/ticket-policy.ts` 的 `TicketAdmissionRow` 结构一致）。 */
export interface EmployeeTicketAdmissionRow {
    /** 该来源是否接收全部消息（false = 只收点名；webhook 类无发信人 → true）。 */
    receiveAll: boolean
    /** 名单内、未点名：`inferred` / `ignore`。 */
    listedUnaddressed: 'inferred' | 'ignore'
    /** 名单外、点名：`explicit` / `inferred` / `ignore`。 */
    unlistedAddressed: 'explicit' | 'inferred' | 'ignore'
    /** 名单外、未点名：`inferred` / `ignore`。 */
    unlistedUnaddressed: 'inferred' | 'ignore'
}

/**
 * 任务交付验收（2026-11-01）。
 *
 * 与 `assign.assignReviewEnabled` **不是一件事**，别混：
 *   - `assignReviewEnabled` = **派活之前**的审核（Lead 拆出的活先挂起，真人点头才派）；
 *   - 本组 = **交付之后**的验收（员工说做完了，真人点头才算完）。
 * 一个是「这活要不要派人」，一个是「这活算不算干完」。
 *
 * 打开后任务多一个 `submitted`（待验收）态：员工 `task_complete` 只交付不结算，
 * 任务仍是 in_progress（SLA 看门狗据此跳过 —— 在等人，不是员工卡住），
 * 真人（或 Lead）通过才 completed，打回则退回执行并带原因。
 */
export interface EmployeeTaskSettings {
    /** 验收总开关。`off` = 交付即完成（旧行为）；`on` = 交付进待验收。 */
    reviewMode: 'off' | 'on'
    /**
     * 待验收超时自动通过（小时；0 = 不自动，一直等人）。
     *
     * 为什么要有：验收是**人的动作**，人一忙就忘。没有兜底时任务会永久挂在待验收，
     * 看板越堆越多，最后没人再看它。自动通过会留痕（`reviewed_by = 'system:timeout'`），
     * 面板上能与「人工点头」区分开 —— 不假装是真人验的。
     */
    autoAcceptHours: number
}

/** 数字员工模块全局设置（config.yml `employeeModule` 键的形状）。 */
export interface EmployeeModuleSettings {
    assign: EmployeeAssignSettings
    sla: EmployeeSlaSettings
    fault: EmployeeFaultSettings
    match: EmployeeMatchSettings
    meeting: EmployeeMeetingSettings
    session: EmployeeSessionSettings
    routine: EmployeeRoutineSettings
    storage: EmployeeStorageSettings
    ticket: EmployeeTicketSettings
    task: EmployeeTaskSettings
}

/**
 * 会话生命周期（P0-4，2026-10-31）。
 *
 * 背景：**DSH 自带自动压缩**（compaction-basic，`auto` 默认开、阈值 80%），所以模块侧不需要
 * 再做"压缩"。但压缩是"摘要替换旧历史"，反复压缩会变成"摘要的摘要"，长跑半年后早期信息
 * 保真度持续衰减。这个分组提供更彻底的兜底：**定期重开会话**，用确定性的交接摘要重新起头。
 *
 * 默认全关（`rebuildEnabled: false`）—— 重开会丢掉当前对话上下文，属于有代价的操作，
 * 必须由人显式打开。
 */
export interface EmployeeSessionSettings {
    /** 自动重构总开关。默认 false：不开则完全维持现状（DSH 自动压缩照旧生效）。 */
    rebuildEnabled: boolean
    /** 触发维度：`turns` = 按对话轮次累计；`tasks` = 按完成的任务数累计。 */
    rebuildTrigger: 'turns' | 'tasks'
    /** 按轮次：主线会话每累计这么多轮，就重开一次（只作用于单聊主线，任务会话不动）。 */
    rebuildAfterTurns: number
    /** 按任务数：主线会话每累计完成这么多任务，就重开一次。 */
    rebuildAfterTasks: number
}

/**
 * 常驻职责（Routine）总开关与限流（G1，2026-11-01）。
 *
 * 对标 Grok Bot 的 routine：员工有固定职责，**没人发话也会按点/按事件自己开工**。
 * 两条触发路各给一个总开关 —— 它们是两种完全不同的打扰频率（定时是「按计划」，
 * 事件是「跟着业务走」），一起关会让人没法只留一种。
 *
 * ⚠️ 这里的开关是**模块级总闸**，再叠加每条职责自己的 `enabled`：
 * 总闸关了 = 所有这类职责都不被叫醒（但定义保留）；单条关了 = 只停那一条。
 * 两层是「与」关系 —— 排查「职责没触发」时先看总闸，再看单条。
 */
export interface EmployeeRoutineSettings {
    /** 定时职责总开关：false = 不扫描 `next_run_at`，所有定时职责静默。 */
    scheduleEnabled: boolean
    /** 事件职责总开关：false = 不消费事件队列（事件照常入队，开回来会补发）。 */
    eventEnabled: boolean
    /**
     * 单轮最多唤醒几条（防雪崩）。
     *
     * 巡检 60s 一轮；如果同一时刻有 20 条职责到点，一次性全叫醒会同时起 20 个模型会话，
     * 把并发额度和 CPU 一起吃满。调大 = 更准时但峰值更猛；调小 = 高峰会摊到后面几轮。
     */
    maxRunsPerTick: number
    /**
     * 逾期补偿窗口（分钟）：机器睡眠/离线恢复后，**超过这个时长的错过的点不再补跑**，
     * 直接排下一轮。0 = 只补跑「正好这一分钟」的，更早的一律跳过。
     *
     * 为什么需要：笔记本合盖一夜，早上打开时「每 10 分钟一次」的职责会积压 144 次。
     * 全补跑 = 一次烧掉十几个小时额度的模型调用，且员工会收到一长串过期指令。
     */
    catchUpMinutes: number
}

/* ── 代码级默认值（唯一真源；改这里 = 全局生效） ─────────────────────────── */
export const DEFAULT_EMPLOYEE_MODULE_SETTINGS: EmployeeModuleSettings = {
    assign: {
        assignReviewEnabled: false,
        reviewTimeoutAction: 'reject',
        reviewTimeoutMinutes: 30,
        maxItemsPerCall: 8,
        intentAwaitingTimeoutSeconds: 60,
        intentMaxAttempts: 3,
        intentRosterMode: 'team-and-all',
        intentMergeWindowSeconds: 30,
        goalSplitMaxChars: 120,
    },
    sla: {
        outputStallMinutes: 10,
        progressStallMinutes: 15,
        escalateMinutes: 45,
        deadlineMinutes: 120,
        autoRecycle: true,
        reclaimCooldownMinutes: 10,
        maxReclaims: 3,
    },
    fault: {
        maxRetries: 3,
        leadProxyEnabled: true,
        approvalTimeoutMinutes: 30,
    },
    match: {
        weightTags: 0.4,
        weightKeyword: 0.3,
        weightLoad: 0.2,
        weightSuccess: 0.1,
        loadFull: 5,
    },
    meeting: {
        maxRounds: 3,
        minAgree: 2,
        allowVote: false,
    },
    session: {
        rebuildEnabled: false,
        rebuildTrigger: 'turns',
        rebuildAfterTurns: 60,
        rebuildAfterTasks: 20,
    },
    routine: {
        // 默认开：真正的闸门是「每条职责自己 enabled」+「必须显式创建」。
        // 没有职责时开/关毫无副作用；有关闭需求的人会去关单条，而不是关总闸。
        scheduleEnabled: true,
        eventEnabled: true,
        maxRunsPerTick: 3,
        catchUpMinutes: 30,
    },
    storage: {
        // 空 = 不设置 → `~/.dasep`（保持既有行为，升级不改变任何路径）。
        resourceRoot: '',
    },
    ticket: {
        // 默认保守：observe + 无启用规则 = 一条 inferred 都接不了（explicit 指派照常）。
        paused: false,
        acceptMode: 'observe',
        byEmployee: {},
        enabledRules: [],
        evalTimeoutSeconds: 120,
        sources: {},
    },
    task: {
        // 默认开：这就是本组存在的理由 —— 交付必须有人点头。
        // 嫌麻烦改 'off' 即可回到「打勾即完成」，与旧行为完全一致。
        reviewMode: 'on',
        // 72h 兜底：人忘了一周内还有救，且留痕可查（system:timeout）。
        autoAcceptHours: 72,
    },
}

/* ── 逐字段清洗（类型不符/越界 → 回落默认；绝不动相邻字段） ───────────────── */

function toBool(v: unknown, fallback: boolean): boolean {
    return typeof v === 'boolean' ? v : fallback
}

function toAction(v: unknown, fallback: 'auto-approve' | 'reject' | 'escalate'): 'auto-approve' | 'reject' | 'escalate' {
    return v === 'auto-approve' || v === 'reject' || v === 'escalate' ? v : fallback
}

function toRosterMode(v: unknown, fallback: 'team-and-all' | 'team-only'): 'team-and-all' | 'team-only' {
    return v === 'team-and-all' || v === 'team-only' ? v : fallback
}

/** 会话重建触发维度清洗：`turns`（按轮次）/ `tasks`（按完成任务数）。 */
function toTrigger(v: unknown, fallback: 'turns' | 'tasks'): 'turns' | 'tasks' {
    return v === 'turns' || v === 'tasks' ? v : fallback
}

/** 整数清洗：clamp 到 [min,max]；非整数先取整（四舍五入），NaN/Infinity 回落默认。 */
function toInt(v: unknown, fallback: number, min: number, max: number): number {
    const n = typeof v === 'number' ? Math.round(v) : Number.NaN
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
}

/**
 * 小时数清洗（`task.autoAcceptHours` 专用）：**0 合法**（= 关掉兜底），越界回落默认。
 *
 * 为什么不能直接用 `toInt`：它是 clamp 语义，一个笔误 `-1` 会被夹成 0 —— 从「72h 自动通过」
 * 静默变成「永不自动通过」，等于把兜底关掉了。这类「配置写错 = 悄悄降级」比报错难查得多，
 * 所以越界一律回到默认值，只有明确的 0 才算「我不要兜底」。
 */
function toHours(v: unknown, fallback: number, max: number): number {
    if (v === 0) return 0
    const n = typeof v === 'number' ? Math.round(v) : Number.NaN
    if (!Number.isFinite(n) || n < 1 || n > max) return fallback
    return n
}

/** 小数清洗（权重）：clamp 到 [0,1]；非法回落默认。 */
function toWeight(v: unknown, fallback: number): number {
    const n = typeof v === 'number' ? v : Number.NaN
    if (!Number.isFinite(n)) return fallback
    return Math.min(1, Math.max(0, n))
}

/**
 * 目录清洗：trim + 去掉尾部分隔符。
 *
 * 只做字符串规整，**不做绝对路径校验**（那是后端 `resource-root.ts` 的事：前端在没装后端 /
 * 老版本后端时也要能原样回显）。空串 = 不设置。
 */
function toDir(v: unknown, fallback: string): string {
    if (typeof v !== 'string') return fallback
    const trimmed = v.trim().replace(/[\\/]+$/, '')
    return trimmed === '' ? fallback : trimmed
}

/** 接单模式清洗：非法值 → 回落默认（脏值绝不等于放权）。 */
function toAcceptMode(v: unknown, fallback: 'off' | 'observe' | 'auto'): 'off' | 'observe' | 'auto' {
    return v === 'off' || v === 'observe' || v === 'auto' ? v : fallback
}

/** 字符串列表清洗：trim、去空、去重、保序；非数组 → 空数组。 */
function toStringList(v: unknown): string[] {
    if (!Array.isArray(v)) return []
    const out: string[] = []
    for (const item of v) {
        if (typeof item !== 'string') continue
        const name = item.trim()
        if (name === '' || out.includes(name)) continue
        out.push(name)
    }
    return out
}

/**
 * 准入行清洗：**单格非法只回落该格**（不整行丢弃）——整行丢弃会让一个笔误把整个来源
 * 悄悄打回内置默认，比逐格回落更难排查。非法格一律落到最窄的 `ignore`。
 */
function toAdmissionRows(v: unknown): Record<string, EmployeeTicketAdmissionRow> {
    const out: Record<string, EmployeeTicketAdmissionRow> = {}
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
        const name = key.trim()
        if (name === '' || value === null || typeof value !== 'object') continue
        const row = value as Record<string, unknown>
        out[name] = {
            receiveAll: row.receiveAll === true,
            listedUnaddressed: row.listedUnaddressed === 'ignore' ? 'ignore' : 'inferred',
            unlistedAddressed:
                row.unlistedAddressed === 'explicit' || row.unlistedAddressed === 'inferred' ? row.unlistedAddressed : 'ignore',
            unlistedUnaddressed: row.unlistedUnaddressed === 'inferred' ? 'inferred' : 'ignore',
        }
    }
    return out
}

/** 员工级模式覆盖清洗：值不合法的键丢弃（= 该员工回落模块默认，不会因笔误被放宽）。 */
function toModeMap(v: unknown): Record<string, 'off' | 'observe' | 'auto'> {
    const out: Record<string, 'off' | 'observe' | 'auto'> = {}
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return out
    for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
        const id = key.trim()
        if (id === '') continue
        const mode = toAcceptMode(value, 'off')
        // toAcceptMode 的兜底是 'off'（最窄）——这里只在值确实合法时才写，避免把非法值固化成 off。
        if (value === mode) out[id] = mode
    }
    return out
}

/**
 * 任意来源的 `employeeModule` 值（config.yml 读出的 / RPC 传回的 / undefined）→ 类型化生效设置。
 * 逐字段合并：配置缺失或不合法的字段回落代码默认，其余字段照常生效（部分配置不拖垮整组）。
 */
export function parseEmployeeModuleSettings(raw: unknown): EmployeeModuleSettings {
    const d = DEFAULT_EMPLOYEE_MODULE_SETTINGS
    const obj = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const assign = obj.assign !== null && typeof obj.assign === 'object' ? (obj.assign as Record<string, unknown>) : {}
    const sla = obj.sla !== null && typeof obj.sla === 'object' ? (obj.sla as Record<string, unknown>) : {}
    const fault = obj.fault !== null && typeof obj.fault === 'object' ? (obj.fault as Record<string, unknown>) : {}
    const match = obj.match !== null && typeof obj.match === 'object' ? (obj.match as Record<string, unknown>) : {}
    const meeting = obj.meeting !== null && typeof obj.meeting === 'object' ? (obj.meeting as Record<string, unknown>) : {}
    const session = obj.session !== null && typeof obj.session === 'object' ? (obj.session as Record<string, unknown>) : {}
    const routine = obj.routine !== null && typeof obj.routine === 'object' ? (obj.routine as Record<string, unknown>) : {}
    const storage = obj.storage !== null && typeof obj.storage === 'object' ? (obj.storage as Record<string, unknown>) : {}
    const ticket = obj.ticket !== null && typeof obj.ticket === 'object' ? (obj.ticket as Record<string, unknown>) : {}
    const task = obj.task !== null && typeof obj.task === 'object' ? (obj.task as Record<string, unknown>) : {}
    return {
        assign: {
            assignReviewEnabled: toBool(assign.assignReviewEnabled, d.assign.assignReviewEnabled),
            reviewTimeoutAction: toAction(assign.reviewTimeoutAction, d.assign.reviewTimeoutAction),
            reviewTimeoutMinutes: toInt(assign.reviewTimeoutMinutes, d.assign.reviewTimeoutMinutes, 1, 60 * 24),
            maxItemsPerCall: toInt(assign.maxItemsPerCall, d.assign.maxItemsPerCall, 1, 32),
            intentAwaitingTimeoutSeconds: toInt(assign.intentAwaitingTimeoutSeconds, d.assign.intentAwaitingTimeoutSeconds, 5, 3600),
            intentMaxAttempts: toInt(assign.intentMaxAttempts, d.assign.intentMaxAttempts, 1, 10),
            intentRosterMode: toRosterMode(assign.intentRosterMode, d.assign.intentRosterMode),
            intentMergeWindowSeconds: toInt(assign.intentMergeWindowSeconds, d.assign.intentMergeWindowSeconds, 0, 600),
            goalSplitMaxChars: toInt(assign.goalSplitMaxChars, d.assign.goalSplitMaxChars, 20, 2000),
        },
        sla: {
            outputStallMinutes: toInt(sla.outputStallMinutes, d.sla.outputStallMinutes, 1, 60 * 24),
            progressStallMinutes: toInt(sla.progressStallMinutes, d.sla.progressStallMinutes, 1, 60 * 24),
            escalateMinutes: toInt(sla.escalateMinutes, d.sla.escalateMinutes, 1, 60 * 24),
            deadlineMinutes: toInt(sla.deadlineMinutes, d.sla.deadlineMinutes, 5, 60 * 24 * 7),
            autoRecycle: toBool(sla.autoRecycle, d.sla.autoRecycle),
            reclaimCooldownMinutes: toInt(sla.reclaimCooldownMinutes, d.sla.reclaimCooldownMinutes, 0, 60 * 24),
            maxReclaims: toInt(sla.maxReclaims, d.sla.maxReclaims, 0, 20),
        },
        fault: {
            maxRetries: toInt(fault.maxRetries, d.fault.maxRetries, 0, 20),
            leadProxyEnabled: toBool(fault.leadProxyEnabled, d.fault.leadProxyEnabled),
            approvalTimeoutMinutes: toInt(fault.approvalTimeoutMinutes, d.fault.approvalTimeoutMinutes, 1, 60 * 24),
        },
        match: {
            weightTags: toWeight(match.weightTags, d.match.weightTags),
            weightKeyword: toWeight(match.weightKeyword, d.match.weightKeyword),
            weightLoad: toWeight(match.weightLoad, d.match.weightLoad),
            weightSuccess: toWeight(match.weightSuccess, d.match.weightSuccess),
            loadFull: toInt(match.loadFull, d.match.loadFull, 1, 100),
        },
        meeting: {
            maxRounds: toInt(meeting.maxRounds, d.meeting.maxRounds, 1, 20),
            minAgree: toInt(meeting.minAgree, d.meeting.minAgree, 1, 64),
            allowVote: toBool(meeting.allowVote, d.meeting.allowVote),
        },
        session: {
            rebuildEnabled: toBool(session.rebuildEnabled, d.session.rebuildEnabled),
            rebuildTrigger: toTrigger(session.rebuildTrigger, d.session.rebuildTrigger),
            rebuildAfterTurns: toInt(session.rebuildAfterTurns, d.session.rebuildAfterTurns, 5, 1000),
            rebuildAfterTasks: toInt(session.rebuildAfterTasks, d.session.rebuildAfterTasks, 1, 500),
        },
        routine: {
            scheduleEnabled: toBool(routine.scheduleEnabled, d.routine.scheduleEnabled),
            eventEnabled: toBool(routine.eventEnabled, d.routine.eventEnabled),
            // 上限 10：再高就不是「摊峰」而是「一次全起」，失去限流意义。
            maxRunsPerTick: toInt(routine.maxRunsPerTick, d.routine.maxRunsPerTick, 1, 10),
            // 0 = 不补跑逾期；上限 1440（一天）—— 超过一天的积压本来也该丢弃。
            catchUpMinutes: toInt(routine.catchUpMinutes, d.routine.catchUpMinutes, 0, 1440),
        },
        storage: {
            resourceRoot: toDir(storage.resourceRoot, d.storage.resourceRoot),
        },
        ticket: {
            paused: toBool(ticket.paused, d.ticket.paused),
            acceptMode: toAcceptMode(ticket.acceptMode, d.ticket.acceptMode),
            byEmployee: toModeMap(ticket.byEmployee),
            enabledRules: toStringList(ticket.enabledRules),
            // 下限 15 秒（再短等于没评估），上限 30 分钟（评估卡死也不该拖住整条话题）。
            evalTimeoutSeconds: toInt(ticket.evalTimeoutSeconds, d.ticket.evalTimeoutSeconds, 15, 1800),
            sources: toAdmissionRows(ticket.sources),
        },
        task: {
            // 只有字面 'off' 才关：写错（如 'false' / 'OFF'）一律留在 on —— 验收是安全侧，
            // 宁可多点一次通过，也不要因为笔误让交付悄悄算完成。
            reviewMode: task.reviewMode === 'off' ? 'off' : d.task.reviewMode,
            // 0 = 不自动；负数/超上限回落默认（见 toHours：clamp 会把笔误静默变成「永不兜底」）。
            autoAcceptHours: toHours(task.autoAcceptHours, d.task.autoAcceptHours, 24 * 30),
        },
    }
}

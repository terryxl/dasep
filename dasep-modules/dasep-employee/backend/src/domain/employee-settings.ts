/**
 * 数字员工模块全局设置（共享层，纯类型 + 纯函数；除长会话组引 dasep-common 的配置单一真源外**零 import**）。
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

// 长会话组：类型 + 代码级默认值 + 逐字段清洗的单一真源在 dasep-common（两端共用同一形状）。
import {
    createDefaultLongConversationConfig,
    parseLongConversationConfig,
    type LongConversationConfig,
} from '@dasep-ai/common'

/* ── 分组接口 ─────────────────────────────────────────────────────────────── */

/** 任务派发：审核开关 + Lead 意图链 + 派单上限。 */
export interface EmployeeAssignSettings {
    /**
     * 派单前人工审核开关（2026-10-30 占位，**2026-11-01 真正落地**）：true = Lead 拆分出的任务
     * 先停在「待派发」（`dispatch_state='proposed'`），真人批准后才认领并投喂执行员工。
     *
     * **默认 true**：用户口径是「默认要真人确认，也可以关掉」。关掉 = 回到旧的「派完即开工」。
     * 只拦 Lead 的 `task_assign`；@员工 / 人工建单 / Lead 意图那条路不经过这道闸（入口不同，
     * 那些本来就是真人自己发起的动作，再拦一次等于让人确认自己说过的话）。
     */
    assignReviewEnabled: boolean
    /**
     * 待派发超时动作：auto-approve=到点自动放行并派工；reject=到点自动驳回（草案作废）；
     * escalate=不动，一直等人（默认 —— 把人该做的决定替人做了，比不做事更糟糕）。
     */
    reviewTimeoutAction: 'auto-approve' | 'reject' | 'escalate'
    /** 审核超时时长（分钟；只在 reviewTimeoutAction ≠ escalate 时有意义）。 */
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

/** SLA 看门狗（助理）（巡检器每轮读取）。 */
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
 *   - `assignReviewEnabled` = **派活之前**的审核（Lead 拆出的活先停「待派发」，真人点头才派）；
 *   - 本组 = **交付之后**的验收（员工说做完了，真人点头才算完）。
 * 一个是「这活要不要派人」，一个是「这活算不算干完」。两道闸都开时，一条任务会经过
 * 真人两次点头（派之前 + 交之后）—— 想少点一次就关掉其中一道。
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
    /**
     * 求助挂起超时（小时；0 = 不兜底，一直等）。
     *
     * 员工 `task_ask` 会把任务挂起、**暂停 SLA 计时**（他确实在等人回话，催他等于催一个
     * 正在等指示的人）。代价是：没人答复就会永久挂着 —— 所以必须有这条兜底。
     * 到点后的动作不是「替人拍板」，而是**恢复执行 + 如实告诉他没人答复**，让他自己按最合理
     * 的方式推进并在 `task_report` 里写清判断。最坏结果是「员工自己做了个决定（可复盘）」，
     * 而不是「任务静默死掉」。
     */
    askTimeoutHours: number
    /**
     * 待开工老化提醒（分钟；0 = 关闭）：pending 任务超过该时长还没人开工时，
     * supervisor tick 催一次（proposed → 提醒真人确认；已批准仍是 pending → 重新派工并提醒）。
     *
     * 为什么需要（L5，2026-11-09）：pending 是**唯一不被任何扫描覆盖**的状态 —— SLA 只看
     * in_progress、验收/答复/派发都有各自兜底，而「派下去了却没人动手」既不催员工也不提醒人，
     * 任务就静静烂在任务板第一页。节流列 `pending_nudge_at` 保证同一任务一轮内只催一次。
     */
    pendingNudgeMinutes: number
    /**
     * 待办提醒（默认开）：四类「等人点头」的待办**增加**时，在应用内提示一次。
     *
     * 为什么需要：待派发 / 待答复 / 待授权 / 待验收都是**后台发生**的 —— 员工在无 UI 会话里
     * 干活，交付和求助不会触发任何前端回调。此前只有员工页头像角标，人不打开那个页面就
     * 完全不知道有人在等他，最后靠 72h 兜底「自动通过」收场 —— 闸门等于没起作用。
     *
     * 提醒口径：**只在数量增加时提示**（减少静默），同一类增量合并成一条；
     * 计数不变不重复打扰（一直不处理就一直不催，那属于 SLA 的事，不是提醒的事）。
     */
    notifyPending: boolean
    /**
     * 交付物快照校验档（2026-11-07）：在 `task_complete` 写检查点之前验证「这次交付
     * 不是凭空发生的」—— 要求小结写清产出，且交付前至少有过一次 `task_report` 进度汇报。
     * - `off`：完全跳过（旧行为）；
     * - `soft`（默认）：只落审计 + warn 日志，**不打断**交付；
     * - `strict`：校验不通过就拒绝交付，并在群里发一条可见回执说明要补什么。
     * 默认 soft 的理由：验收闸门本身已有真人点头，先让校验可观测，不擅自改变现有流程。
     */
    deliverableCheck: 'off' | 'soft' | 'strict'
}

/**
 * 群聊路由（看门狗 Router，2026-11-03）—— 「群里没 @ 任何人时由谁接话」的全局配置面。
 *
 * 只有**模块级**这一份（2026-11-03 用户口径：Router 是看门狗/助理的配置，不落到员工身上）：
 * 员工表单里没有 Router 字段，所以不存在「员工覆盖模块」的两级回落——`employee-rpc` 两处
 * （实发 + 预演）都直接读这里，保证预演与实际分派同口径。
 *
 * 放在「助理」tab 的理由：Router 本身就是助理/看门狗角色 —— 它决定无人 @ 时谁接话、
 * 状态问句谁答，与 SLA 看门狗同属「没人盯着时兜底」的一族。
 */
export interface EmployeeRouterSettings {
    /**
     * Router 用的便宜模型（`<provider>:<modelId>`；空 = 未配置 → 壳侧办公 LLM 桥的全局默认）。
     * 群聊路由每次判定都要烧一次模型调用，用主模型太贵 —— 这里应该选最便宜够用的那个。
     */
    model: string
    /**
     * 严格模式（默认关）：关 = 「进度/状态类」短句与纯日常用语（在不在/收到）由助理按正则直答（零模型开销）；
     * 开 = **没有闲聊过滤**，一切无 @ 消息都交管家走模型判定（正则跳过，判得更准但每次都花钱）。
     * 状态类短句属助理固定职责，两种模式都由助理直答，不受此开关影响。
     */
    strictMode: boolean
}

/**
 * 聊天行为（2026-11-04）—— 数字员工**单聊 / 群聊**的执行中追加消息模式。
 *
 * 模型正在运行时（思考/工具执行）再给员工发一条消息，这条消息怎么进它的会话：
 *   - `steer` 打断模式（默认）：消息进 DSH `next-step`，在**当前步骤边界**（本轮模型调用 /
 *     工具调用返回后）立即插入 = 打断正在跑的那一轮，先处理这条（人发消息的语义）；
 *   - `queue` 排队模式：消息进 DSH `next-turn`，当前轮**读不到**它，本轮结束后自动作为
 *     下一轮处理 = 排到当前任务之后（后台自动入队，不打断）。
 *
 * 消费点（两处，配置值真源都在 config.yml `employeeModule` 键）：
 *   1. 单聊：后端 `employee-session-service.ts#sendChat`（真人给员工单聊发消息 / IM 投喂）
 *      下发 `session/prompt` 的 `mode` 按本项取值；前端桌面单聊（ChatPanel）经
 *      `useChatSession.submit({ mode })` 显式覆盖同一配置，两路同源。
 *   2. 群聊：后端 `employee-rpc.ts#teamChatSend` 对**运行中**员工投喂时按本项取值
 *      （queue=现状排队；steer=打断）。群聊红线不变：消息永不因「有人在跑」被拦截，
 *      差异只在后台投喂给员工时是打断还是排队。
 */
export interface EmployeeChatSettings {
    /** 执行中追加消息模式：steer=打断当前轮立即处理（默认）；queue=排到当前轮结束后。 */
    followupMode: 'steer' | 'queue'
}

/** 数字员工模块全局设置（config.yml `employeeModule` 键的形状）。 */
export interface EmployeeModuleSettings {
    assign: EmployeeAssignSettings
    sla: EmployeeSlaSettings
    fault: EmployeeFaultSettings
    match: EmployeeMatchSettings
    meeting: EmployeeMeetingSettings
    session: EmployeeSessionSettings
    longConversation: LongConversationConfig
    routine: EmployeeRoutineSettings
    storage: EmployeeStorageSettings
    ticket: EmployeeTicketSettings
    task: EmployeeTaskSettings
    im: EmployeeImSettings
    router: EmployeeRouterSettings
    chat: EmployeeChatSettings
}

/**
 * IM 通道（QQ，2026-11-01）—— 让手机 QQ 能直接给员工/群发消息。
 *
 * ## 为什么配置放在员工模块里
 *
 * 通道本体（收 QQ 事件 → 按 `dasep_im_binding` 路由到员工/团队；员工回复 → 回发 QQ）依赖
 * 员工/团队仓储与会话服务，绑定表、绑定页本来也在这个模块。独立成 `dasep-im` 模块的价值
 * 只在「不装就不连」，而本通道**没有凭据就根本不启动**，成本为零。
 *
 * ## 与 DSH 官方 QQ 插件的关系（2026-11-01 晚修正）
 *
 * **两套并存，各用各的机器人**：主程序里用插件（`@tencent-connect/dsh-qqbot`）扫码，
 * 消息进它自己起的 agent（走「新建任务对话」）；数字员工「IM 绑定」页扫码，
 * 凭据落到下面的 `im` 配置，消息进员工/团队。
 *
 * 唯一的红线是**同一个机器人 AppID 不能两边同时收**（会双回），各扫一个机器人即可 ——
 * 所以**不需要停用插件**。本页二维码由模块自己出（官方 SDK `qqbot-connector`），
 * 与插件是否启用无关。
 *
 * ## 官方限制（决定了「只能问答、不能实时推送」）
 *
 * - 单聊被动回复：用户发消息后 **60 分钟**内有效，每条消息最多回 4 次；
 * - 群聊被动回复：**5 分钟**内有效，每条最多 5 次；
 * - **主动消息：每月 4 条**（单聊 per 用户 / 群聊 per 群）—— 所以员工主动说话推不到手机上，
 *   只能「你发一句，它把这段时间的未读一起回给你」。
 */
export interface EmployeeImSettings {
    /** QQ 通道总开关：false = 不连（连客户端都不创建）。 */
    qqEnabled: boolean
    /** QQ 开放平台机器人 AppID（空 = 未配置，通道不启动）。 */
    qqAppId: string
    /** QQ 开放平台机器人 AppSecret（空 = 未配置）。 */
    qqAppSecret: string
    /**
     * 未绑定会话的兜底目标：`''` = 不兜底（按名字/昵称找员工，如「小丽，帮我看下…」）；
     * `employee:<id>` / `team:<id>` = 该 QQ 私聊直接落到这个员工/团队。
     *
     * 与 `dasep_im_binding` 的关系：绑定表是**按会话**的精确映射（在「IM 绑定」页配）；
     * 这里是「所有没配过的会话」的默认落点。逐级回落：绑定 → 本兜底 → 名字解析 → 帮助文案。
     */
    qqDefaultTarget: string
    /**
     * 会话内前缀路由：true = 已绑定的私聊里也可以用「@小丽 …」「小丽 …」临时改投给另一个人
     * （只影响这一条消息，不改绑定）。
     */
    qqAllowInlineRouting: boolean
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
    /**
     * P1-2b：重建交接是否用「真摘要」（LLM 读旧会话档案消息生成中文交接摘要）。
     * 默认 false = 纯锚点交接（与 P1-2 前完全一致，不读旧消息、不调摘要 LLM）。
     * 开 = 交接首段附旧会话摘要；LLM 未注入/失败自动回退锚点，不阻断重建。
     */
    rebuildSummaryEnabled: boolean
    /**
     * P1-2b：交接摘要输出字符预算（截断模型返回文本）。clamp 200~4000，默认 1200。
     */
    rebuildSummaryMaxChars: number
}

/**
 * 长会话（P0-1 骨架配置，2026-11-03）—— 统一长会话分层模型在员工侧的配置面。
 *
 * 与主程序「设置-通用 · 长会话」**同构但独立**：同一形状（类型来自 dasep-common
 * `long-conversation/config.ts`，两端共用）、不同顶层键（这里在 `employeeModule.longConversation`，
 * 主程序在顶层 `longConversation`）、各自持久化、默认值可不同（员工长期记忆默认**开**，
 * 对齐 `dasep_employee.long_term_memory=1`；主程序默认关）。
 *
 * ⚠️ 本组是 P0-1 **骨架配置**：默认值沿用调研结论（compaction 0.8 / retain 0.16 / 摘要开），
 * 当前无消费者（设置页标注「未接线」），由 P0-2（历史摘要）/ P1-1（记忆检索）接线后生效。
 */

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
        // 默认**关**（2026-11-09 改）：开箱即用时「群里说一句 → 员工立即开工」才是预期体验；
        // 默认开会让每条任务都停在「待派发」等人点头，人不在电脑前就等于全员停摆（还会被老化催办反复提醒）。
        // 需要人在派活前把关时，到「设置 → 数字员工 → 派活」显式打开——这是**取舍**，不是安全兜底：
        // 打开后 Lead 拆出的任务先停「待派发」，真人点头才派；人类在群里显式 @ 员工仍不过闸（当场点名即确认）。
        assignReviewEnabled: false,
        // 默认 escalate = 不替人做决定（一直等）。auto-approve/reject 是显式选择才生效。
        reviewTimeoutAction: 'escalate',
        reviewTimeoutMinutes: 30,
        maxItemsPerCall: 8,
        // 240 秒（2026-11-03 从 60 上调）：意图只有 awaiting / pending 两态，没有「处理中」，
        // Lead 正在拆任务 + 调工具（本地 qwen3:14b 常见 60s+）会被巡检误判「未给判定」并置 failed，
        // 之后 Lead 真答了也写不回去。兜底巡检本身 60 秒一轮，实际精度按分钟取整。
        intentAwaitingTimeoutSeconds: 240,
        intentMaxAttempts: 3,
        intentRosterMode: 'team-and-all',
        intentMergeWindowSeconds: 30,
        goalSplitMaxChars: 120,
    },
    sla: {
        outputStallMinutes: 10,
        progressStallMinutes: 15,
        escalateMinutes: 45,
        // 480 分钟（2026-11-03 从 120 上调）：120 分钟会把做报表 / 调研 / 长文档这类
        // 正常长活判 overdue，叠加 autoRecycle 后自动退回待认领，回收 3 次进死信 —— 系统性误伤。
        // 8 小时 ≈ 一个工作日，仍能兜住「永远做不完」的任务。autoRecycle 保持开：
        // 它是任务卡死的唯一自动兜底，关掉会让卡住的任务一直占着人。
        deadlineMinutes: 480,
        autoRecycle: true,
        reclaimCooldownMinutes: 10,
        maxReclaims: 3,
    },
    fault: {
        maxRetries: 3,
        leadProxyEnabled: true,
        // 120 分钟（2026-11-03 从 30 上调）：超时按「拒绝」结案（fail-closed），任务是跟着失败的。
        // 30 分钟意味着人离开一小时，所有中危授权全死 —— 对非值守场景过于苛刻。
        approvalTimeoutMinutes: 120,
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
        // P1-2b：真摘要交接默认关（纯锚点，行为同 P1-2 前）；字符预算默认 1200。
        rebuildSummaryEnabled: false,
        rebuildSummaryMaxChars: 1200,
    },
    // P0-1 骨架：默认值沿用调研结论（compaction 0.8 / retain 0.16 / 摘要开 / 注入预算 4000）；
    // 长期记忆默认开（对齐 dasep_employee.long_term_memory=1）。与主程序侧唯一差异 = 记忆开关
    // （主程序默认关，见 dasep-desktop store/longConversationSettingsStore.ts）。
    longConversation: createDefaultLongConversationConfig(),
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
        // 24h：一天的等待足够任何人回一句话；再久就是没人管，该让员工自己往前走了。
        askTimeoutHours: 24,
        // 30 分钟：够员工接活/接受派工，又不至于半小时就刷一次群。
        pendingNudgeMinutes: 30,
        // 默认开：提醒是三道闸唯一的「主动推」通道，关掉就等于退回「人去翻角标」。
        notifyPending: true,
        // 默认 soft：先可观测、不打断；要硬拦在设置里改 'strict'。
        deliverableCheck: 'soft',
    },
    im: {
        // 默认关：没有凭据也连不上，但「关」能让人明确知道通道没跑（而不是报一堆连接错误）。
        qqEnabled: false,
        qqAppId: '',
        qqAppSecret: '',
        // 不兜底 = 按名字找人（「小丽，帮我看下…」），与既有 IM 绑定页的「默认档」口径一致。
        qqDefaultTarget: '',
        // 允许前缀改投：一句话本该能绕开绑定找人，不给开关会让人以为「@ 了没反应」。
        qqAllowInlineRouting: true,
    },
    router: {
        // 空 = 跟随壳侧办公 LLM 桥的全局默认；想省成本就在这里指定一个便宜模型。
        model: '',
        // 默认关：状态正则直答零成本且够准；开了之后每条无 @ 消息都要烧一次模型调用。
        strictMode: false,
    },
    chat: {
        // 默认打断（2026-11-04 用户口径）：人发消息 = 让员工停下手上的活先处理这条；
        // 想保护长任务不被打断就改成 queue（本轮结束后自动接续）。
        followupMode: 'steer',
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

/**
 * 派发确认超时（分钟）清洗：**越界一律回落默认**，不用 clamp。
 *
 * 理由同 `toHours`：clamp 会把一个笔误的 `0` 夹成 1 —— 从「30 分钟后自动放行」静默变成
 * 「1 分钟后就自动放行」，等于把「等人点头」这道闸关掉。这里没有「0 = 关闭」的语义，
 * 想关就去关 `assignReviewEnabled`，所以非法值只能是笔误 → 回默认。
 */
function toReviewMinutes(v: unknown, fallback: number): number {
    const n = typeof v === 'number' ? Math.round(v) : Number.NaN
    if (!Number.isFinite(n) || n < 1 || n > 60 * 24) return fallback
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

/** 追加消息模式清洗：`steer`（打断，默认）/ `queue`（排队）；非法值回落默认。 */
function toFollowupMode(v: unknown, fallback: 'steer' | 'queue'): 'steer' | 'queue' {
    return v === 'steer' || v === 'queue' ? v : fallback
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
    const im = obj.im !== null && typeof obj.im === 'object' ? (obj.im as Record<string, unknown>) : {}
    const router = obj.router !== null && typeof obj.router === 'object' ? (obj.router as Record<string, unknown>) : {}
    const chat = obj.chat !== null && typeof obj.chat === 'object' ? (obj.chat as Record<string, unknown>) : {}
    return {
        assign: {
            assignReviewEnabled: toBool(assign.assignReviewEnabled, d.assign.assignReviewEnabled),
            reviewTimeoutAction: toAction(assign.reviewTimeoutAction, d.assign.reviewTimeoutAction),
            reviewTimeoutMinutes: toReviewMinutes(assign.reviewTimeoutMinutes, d.assign.reviewTimeoutMinutes),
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
            // P1-2b：摘要开关默认关；字符预算 clamp 200~4000（与设置页 NumRow 区间一致）。
            rebuildSummaryEnabled: toBool(session.rebuildSummaryEnabled, d.session.rebuildSummaryEnabled),
            rebuildSummaryMaxChars: toInt(session.rebuildSummaryMaxChars, d.session.rebuildSummaryMaxChars, 200, 4000),
        },
        longConversation: parseLongConversationConfig(obj.longConversation, d.longConversation),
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
            // 同上口径：0 是明确的「不兜底」，越界回落默认（别把笔误的 999 夹成 720）。
            askTimeoutHours: toHours(task.askTimeoutHours, d.task.askTimeoutHours, 24 * 30),
            // L5：0 = 关闭（合法的「我就是要一直等」）；越界/笔误回默认（别把 99999 夹成 1440）。
            pendingNudgeMinutes: task.pendingNudgeMinutes === 0 ? 0 : toReviewMinutes(task.pendingNudgeMinutes, d.task.pendingNudgeMinutes),
            // 只有字面 false 才关：提醒关掉是「静默」侧的风险（人看不到闸门），笔误不该让它悄悄失效。
            notifyPending: task.notifyPending === false ? false : d.task.notifyPending,
            // 只认三个字面值，其余（含笔误）回落默认 soft —— 校验不该被笔误悄悄关掉，
            // 也不该被笔误悄悄升成 strict 把正常交付全拦下。
            deliverableCheck:
                task.deliverableCheck === 'strict' || task.deliverableCheck === 'off'
                    ? task.deliverableCheck
                    : d.task.deliverableCheck,
        },
        im: {
            // 只有字面 true 才开：通道一开会去连外网、会替员工回 QQ 消息，笔误不该让它自己上线。
            qqEnabled: im.qqEnabled === true,
            // 凭据只 trim，不校验格式（AppID 是数字串，AppSecret 是随机串；校验归连接时的报错更准确）。
            qqAppId: typeof im.qqAppId === 'string' ? im.qqAppId.trim() : d.im.qqAppId,
            qqAppSecret: typeof im.qqAppSecret === 'string' ? im.qqAppSecret.trim() : d.im.qqAppSecret,
            // 兜底目标只认 `employee:<uuid>` / `team:<uuid>` 两种形状，其余一律当「不兜底」。
            qqDefaultTarget: /^(employee|team):[0-9a-f-]{36}$/i.test(typeof im.qqDefaultTarget === 'string' ? im.qqDefaultTarget.trim() : '')
                ? String(im.qqDefaultTarget).trim()
                : d.im.qqDefaultTarget,
            qqAllowInlineRouting: toBool(im.qqAllowInlineRouting, d.im.qqAllowInlineRouting),
        },
        router: {
            // 模型引用只 trim；格式校验（<provider>:<modelId>）归调用侧 —— 这里松一点，
            // 让手改 yml 写了旧格式也只是「调用时报错」，而不是整组设置被静默清空。
            model: typeof router.model === 'string' ? router.model.trim() : d.router.model,
            // 与 qqEnabled 同口径：只有字面 true 才开 —— 严格模式每条消息都烧钱，笔误不该让它自己上线。
            strictMode: router.strictMode === true,
        },
        chat: {
            // 只有字面 steer/queue 才认；写错（如 'false' / 'steer '）一律回到默认打断 ——
            // 追加消息的打断语义是安全侧（宁可打断也不让消息悄悄排队等不到），笔误不该让它失效。
            followupMode: toFollowupMode(chat.followupMode, d.chat.followupMode),
        },
    }
}

/**
 * 工单来源层（第 7 步）：把外部世界归一化成 core 的 `Trigger`，并给出**位点**。
 *
 * ## 这一层只做四件事
 *
 * 1. **归一化**：群聊 / IM / webhook 三种形状 → 同一个 `SourceEventInput`（字段都是外部不可信数据）。
 * 2. **确定性 id**：`Trigger.id = <source>:<eventId>`。**这是重放安全的唯一支点** ——
 *    `Intake.receive` 按 id 去重（`repo.triggers.get(id)`），所以同一条外部事件重投多少次都只进一次。
 *    用 UUID 就没有这个性质：重启后重投会变成「新事件」，同一台设备的事会被派两遍。
 * 3. **话题逻辑标识**：`ThreadRef` 由来源自己定（群聊=团队、IM=外部会话、webhook=设备/单据），
 *    领域层只要求它**稳定**（订阅关系与 follow-up 都挂在它上面）。
 * 4. **位点**：`cursor = <ISO>#<12 位序号>`，字典序 = 时间序（见 `cursorOf`）。
 *
 * ## 为什么「来源」是 `chat` / `im` / `webhook:<feed>` 而不是一个通用的 `external`
 *
 * Policy 的准入表按来源名分格（`resolveAdmissionRow` 先精确、再家族回退），
 * 而这三者的**名单语义完全不同**：群聊的名单是团队花名册里的 `user:<uuid>`，
 * IM 的名单是外部平台身份映射来的 `user:<uuid>`，webhook 根本没有发信人
 * （只有「推送账号」这类机器 id）。混成一个 key 会让「谁能起活」这件事失去依据。
 *
 * ## 为什么不在这层判「该不该建单」
 *
 * 那是 Policy（`domain/ticket-policy.ts`）与 Assessor 的事。来源层只回答「这条事件
 * 长什么样、属于哪个话题、是不是新的」。混进来就会退回「授权跟着来源走」的老问题。
 */
import { toIsoTime } from '@dasep-ai/common'
import { isoTime, threadKey } from './ticket-core/index.ts'
import type { ChannelRef, ScopeResult, SourceScope, ThreadRef, Trigger } from './ticket-core/index.ts'

/* ── 常量 ──────────────────────────────────────────────────────────────── */

/** 单条事件的正文上限（超出截断并记进 meta）：webhook 可能推整段堆栈，不该整段入库。 */
export const MAX_TRIGGER_TEXT = 8000

/** 一条事件最多关联几个话题（首个是主话题；其余只作上下文）。 */
export const MAX_TRIGGER_THREADS = 5

/** 位点序号的定宽（左补零后字典序才等于数值序）。 */
export const CURSOR_SEQ_WIDTH = 12

/* ── 来源家族与分类 ────────────────────────────────────────────────────── */

/** 来源家族：`webhook:mes` → `webhook`。与 Policy 的家族回退同一口径。 */
export function sourceFamily(source: string): string {
    const at = source.indexOf(':')
    return at < 0 ? source : source.slice(0, at)
}

/**
 * 该来源是否需要位点。
 *
 * 只有 **推送型 feed**（webhook）需要：它会重投历史、也会乱序重试。
 * 群聊 / IM 是实时流，进来的就是当下这条，用位点反而会误杀
 * （同一毫秒内两条消息，第二条的 cursor 不大于第一条就会被判陈旧）。
 */
export function sourceIsCursored(source: string): boolean {
    return sourceFamily(source) === 'webhook'
}

/* ── 位点 ──────────────────────────────────────────────────────────────── */

/**
 * 造一个位点值。`at` 必须是可解析时间（`buildTrigger` 已保证），`seq` 是同一毫秒内的顺序号。
 *
 * 格式 `<ISO 时间>#<12 位序号>`：ISO 定宽 24 字符、序号定宽 12 字符 ⇒ 字符串比较 = 时间比较。
 * 这样 SQL 里 `excluded.cursor > cursor` 一条语句就能表达「只许前进」，不必拆两列写复合比较。
 */
export function cursorOf(at: string, seq = 0): string {
    const iso = isoTime(at)
    const raw = Number.isFinite(seq) ? Math.floor(seq) : 0
    const n = raw > 0 ? Math.min(raw, 999_999_999_999) : 0
    return `${iso}#${String(n).padStart(CURSOR_SEQ_WIDTH, '0')}`
}

/**
 * 拆位点。容忍「老格式」（纯 ISO、没有 `#序号`）—— 手工写入或早期版本留下的值不该让整条链路停摆。
 * 返回 undefined 表示这个值不是一个时间，调用方按「没有位点」处理（首连地板兜底）。
 */
export function decodeCursor(cursor: string): { at: string; seq: number } | undefined {
    const trimmed = cursor.trim()
    if (trimmed === '') return undefined
    const hash = trimmed.lastIndexOf('#')
    const atPart = hash < 0 ? trimmed : trimmed.slice(0, hash)
    const at = isoTime(atPart)
    if (!Number.isFinite(Date.parse(at))) return undefined
    if (hash < 0) return { at, seq: 0 }
    const seqText = trimmed.slice(hash + 1).trim()
    const seq = seqText === '' ? 0 : Number(seqText)
    return { at, seq: Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0 }
}

/** 规范化成统一格式（老格式 → 新格式），让比较永远在同一量纲上。 */
function canonicalCursor(cursor: string): string {
    const decoded = decodeCursor(cursor)
    return decoded === undefined ? cursor.trim() : cursorOf(decoded.at, decoded.seq)
}

/** `left` 是否严格新于 `right`。无法解析的值按原串比较（宁可判新，也不静默丢事件）。 */
export function cursorIsAfter(left: string, right: string): boolean {
    return canonicalCursor(left) > canonicalCursor(right)
}

/* ── 归一化输入 ────────────────────────────────────────────────────────── */

/** 一条待摄取的外部事件（各来源适配器的共同产物，字段全部来自外部、按不可信处理）。 */
export interface SourceEventInput {
    /** 来源 key，必须与 Policy 准入表的行名同源：`chat` / `im` / `webhook:<feed>` / `ui`。 */
    source: string
    /** 事件在来源内的唯一 id（决定 `Trigger.id`，重放靠它去重）。 */
    eventId: string
    /** 事件发生时间（ISO；也接受 epoch 秒/毫秒，适配器已归一）。 */
    at: string
    text: string
    /** 发件人 id（来源内）；webhook 用推送账号 id（如 `plc`）。 */
    actorId: string
    human: boolean
    addressed?: 'mention' | 'direct'
    /** 主话题（评估落在它上面）。 */
    thread: ThreadRef
    /** 同一事件还关联的话题（引用回复、跨群转发）；只作上下文。 */
    extraThreads?: readonly ThreadRef[]
    channel?: ChannelRef
    url?: string
    /** 同一毫秒内的顺序号（纳入位点；webhook 有 `seq` 时必填）。 */
    seq?: number
    meta?: Record<string, unknown>
}

/** 校验失败的分类（人要能一眼看出是哪一格填错了）。 */
export type TriggerRejectionCode = 'source' | 'eventId' | 'at' | 'text' | 'thread' | 'actor'

export type TriggerBuild =
    | { ok: true; trigger: Trigger; cursor: string }
    | { ok: false; code: TriggerRejectionCode; message: string }

/** `Trigger.id` 的确定性规则：来源 + 来源侧事件 id。**换掉它等于放弃重放安全。** */
export function triggerIdOf(source: string, eventId: string): string {
    return `${source}:${eventId}`
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : '')
const asId = (value: unknown): string => asText(value).trim()
const hasBlank = (value: string): boolean => /\s/.test(value)

/** 清理话题引用：去空、去重（保留首个，即主话题）、截断到上限。 */
function normalizeThreads(thread: ThreadRef, extra: readonly ThreadRef[] | undefined, meta: Record<string, unknown>): ThreadRef[] {
    const out: ThreadRef[] = []
    const seen = new Set<string>()
    for (const ref of [thread, ...(extra ?? [])]) {
        if (ref === undefined || ref === null) continue
        const source = asId((ref as ThreadRef).source)
        const id = asId((ref as ThreadRef).id)
        if (source === '' || id === '' || hasBlank(source) || hasBlank(id)) continue
        const key = `${source}:${id}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ source, id })
    }
    if (out.length > MAX_TRIGGER_THREADS) {
        meta['threadsTruncated'] = out.length - MAX_TRIGGER_THREADS
        out.length = MAX_TRIGGER_THREADS
    }
    return out
}

function normalizeChannel(channel: ChannelRef | undefined, meta: Record<string, unknown>): ChannelRef | undefined {
    if (channel === undefined || channel === null) return undefined
    const source = asId((channel as ChannelRef).source)
    const thread = asId((channel as ChannelRef).thread)
    const raw = (channel as ChannelRef).address
    const address: Record<string, string> = {}
    if (raw !== null && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
            if (typeof value === 'string' && value !== '') address[key] = value
        }
    }
    if (source === '' || thread === '' || Object.keys(address).length === 0) {
        // 回发地址不合法只意味着「答不了话」，不该连累事件本身；但要留痕，别静默。
        meta['channelDropped'] = true
        return undefined
    }
    return { source, thread, address }
}

/**
 * 归一化 → `Trigger`。**唯一校验入口**（适配器不各自校验，避免「这个来源查了、那个没查」）。
 *
 * 顺序有讲究：先校验与内容无关的身份字段（source / eventId / at），再校验正文与话题。
 * 任一格不合法就整条拒绝并说清是哪一格 —— 静默丢弃是这类接线里最难查的故障。
 */
export function buildTrigger(input: SourceEventInput): TriggerBuild {
    const source = asId(input.source)
    if (source === '' || hasBlank(source)) {
        return { ok: false, code: 'source', message: 'source 必须是非空且不含空白的 key（如 chat / im / webhook:mes）' }
    }
    const eventId = asId(input.eventId)
    if (eventId === '' || eventId.length > 200 || hasBlank(eventId)) {
        return { ok: false, code: 'eventId', message: 'eventId 必须是非空、不含空白且不超过 200 字符的来源侧唯一 id' }
    }
    const at = isoTime(asId(input.at))
    if (!Number.isFinite(Date.parse(at))) {
        return { ok: false, code: 'at', message: 'at 必须是可解析的时间（ISO 字符串或 epoch 毫秒）' }
    }
    const rawText = asText(input.text).trim()
    if (rawText === '') {
        return { ok: false, code: 'text', message: 'text 不能为空：没有正文的事件无法判定该不该成事' }
    }
    const actorId = asId(input.actorId)
    if (actorId === '' || hasBlank(actorId)) {
        return { ok: false, code: 'actor', message: 'actorId 必须是非空且不含空白的发件人 id（webhook 用推送账号 id）' }
    }

    const meta: Record<string, unknown> = { ...(input.meta ?? {}) }
    const threads = normalizeThreads(input.thread, input.extraThreads, meta)
    if (threads.length === 0) {
        return { ok: false, code: 'thread', message: 'thread 必须给出 source 与 id（领域层要求事件至少属于一个话题）' }
    }

    let text = rawText
    if (text.length > MAX_TRIGGER_TEXT) {
        meta['textChars'] = text.length
        meta['textTruncated'] = true
        text = text.slice(0, MAX_TRIGGER_TEXT)
    }
    // 来源侧事件 id 与 Trigger.id 不同（派给多个员工时 eventId 带后缀），分开留痕便于对账。
    meta['sourceEventId'] = eventId
    const channel = normalizeChannel(input.channel, meta)

    const trigger: Trigger = {
        id: triggerIdOf(source, eventId),
        source,
        threads,
        actor: { source, id: actorId },
        human: input.human === true,
        ...(input.addressed === 'mention' || input.addressed === 'direct' ? { addressed: input.addressed } : {}),
        at,
        text,
        ...(channel === undefined ? {} : { channel }),
        ...(asText(input.url).trim() === '' ? {} : { url: asText(input.url).trim() }),
        meta,
    }
    return { ok: true, trigger, cursor: cursorOf(at, input.seq ?? 0) }
}

/** 主话题 key（位点作用域、审计、日志都用它）。 */
export function primaryThreadKey(trigger: Pick<Trigger, 'threads'>): string {
    const first = trigger.threads[0]
    return first === undefined ? '' : threadKey(first)
}

/* ── 来源适配器：群聊 ──────────────────────────────────────────────────── */

/**
 * 群聊消息。话题 = **团队**（`chat:<teamId>`）：一个群就是一条话题线，
 * 后续在同一个群里说的「顺手补充」都会 fan-out 到订阅了该话题的工单。
 */
export interface ChatSourceInput {
    teamId: string
    messageId: string
    at: string
    text: string
    senderId: string
    senderKind: 'human' | 'employee' | 'system'
    senderName?: string
    /** 被点名的员工（`parseMentions` 已解析好；来源层不重复认名字）。 */
    addressedEmployeeIds?: readonly string[]
    /** 派给指定员工时用（`chatSourceEvents` 会为每个人各造一条事件）。 */
    forEmployeeId?: string
    url?: string
}

function chatEventOf(input: ChatSourceInput): SourceEventInput {
    const teamId = input.teamId.trim()
    const target = input.forEmployeeId?.trim() ?? ''
    const human = input.senderKind === 'human'
    const mentioned = human && (target !== '' || (input.addressedEmployeeIds ?? []).some((id) => id.trim() !== ''))
    return {
        source: 'chat',
        // 同一条消息派给 N 个人 = N 条事件（一人一张工单，与任务板「每被@员工 1 任务」同口径）；
        // 后缀必须确定性，否则重启重投会造出第二张单。
        eventId: target === '' ? input.messageId : `${input.messageId}@${target}`,
        at: input.at,
        text: input.text,
        actorId: input.senderId,
        human,
        ...(mentioned ? { addressed: 'mention' as const } : {}),
        thread: { source: 'chat', id: teamId },
        channel: { source: 'chat', thread: teamId, address: { teamId } },
        ...(input.url === undefined ? {} : { url: input.url }),
        meta: {
            teamId,
            messageId: input.messageId,
            senderKind: input.senderKind,
            ...(input.senderName === undefined ? {} : { senderName: input.senderName }),
            // 判定层读到 employeeId 就跳过打分直接派（第 5 步 targetEmployeeOf）。
            ...(target === '' ? {} : { employeeId: target }),
        },
    }
}

/**
 * 一条群聊消息 → 若干事件。
 *
 * 点了几个人就出几条（各带 `meta.employeeId`），没点人出 1 条（是否成事交给 Policy + 判定）：
 * 工单模型的 owner 是**单个**员工（`owner_employee_id` 一列），一张单两个执行人是它表达不了的，
 * 硬凑成「一张单多派工」会让「谁汇报 ready」失去唯一性。
 */
export function chatSourceEvents(input: ChatSourceInput): SourceEventInput[] {
    // 员工/系统发言**永远**不按人分发：群里员工之间互相 @ 会形成唤醒环，
    // 而且带 `meta.employeeId` 的事件会让判定层跳过打分直接派给他自己。
    if (input.senderKind !== 'human') return [chatEventOf({ ...input, addressedEmployeeIds: [], forEmployeeId: '' })]
    const targets = [...new Set((input.addressedEmployeeIds ?? []).map((id) => id.trim()).filter((id) => id !== ''))]
    const explicit = input.forEmployeeId?.trim() ?? ''
    if (explicit !== '') return [chatEventOf({ ...input, forEmployeeId: explicit })]
    if (targets.length === 0) return [chatEventOf(input)]
    return targets.map((id) => chatEventOf({ ...input, forEmployeeId: id }))
}

/* ── 来源适配器：IM（微信 / QQ） ────────────────────────────────────────── */

/**
 * IM 外部消息。话题 = 外部会话（`im:<channel>:<externalKey>`），DASEP 内部的群聊**不是**这个来源
 * （那条走 `chat`）：两者的名单语义不同（外部身份要先经 `dasep_im_user` 映射）。
 */
export interface ImSourceInput {
    channel: 'wechat' | 'qq'
    chatType: 'dm' | 'group'
    externalKey: string
    messageId: string
    at: string
    text: string
    platformUserId: string
    senderName?: string
    human?: boolean
    addressed?: 'mention' | 'direct'
    /** 解析出的员工（`employee/imResolveText` 的结论）。 */
    targetEmployeeId?: string
    /** 外部消息自带的业务话题；缺省用 `channel:externalKey`。 */
    threadId?: string
    url?: string
}

export function imSourceEvent(input: ImSourceInput): SourceEventInput {
    const threadId = (input.threadId ?? `${input.channel}:${input.externalKey}`).trim()
    const target = input.targetEmployeeId?.trim() ?? ''
    const addressed = input.addressed ?? (input.chatType === 'dm' ? 'direct' : undefined)
    return {
        source: 'im',
        eventId: input.messageId,
        at: input.at,
        text: input.text,
        actorId: input.platformUserId,
        human: input.human !== false,
        ...(addressed === undefined ? {} : { addressed }),
        thread: { source: 'im', id: threadId },
        channel: {
            source: 'im',
            thread: threadId,
            address: { channel: input.channel, chatType: input.chatType, externalKey: input.externalKey },
        },
        ...(input.url === undefined ? {} : { url: input.url }),
        meta: {
            channel: input.channel,
            chatType: input.chatType,
            externalKey: input.externalKey,
            messageId: input.messageId,
            ...(input.senderName === undefined ? {} : { senderName: input.senderName }),
            ...(target === '' ? {} : { employeeId: target }),
        },
    }
}

/* ── 来源适配器：Webhook ───────────────────────────────────────────────── */

/** feed 命名：路由里出现，必须收窄（`/webhook/mes` → feed `mes`）。 */
const FEED_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export interface WebhookIngestInput {
    /** 提醒：`webhook:<feed>` 是来源 key，也是 Policy 准入表的家族回退依据。 */
    feed: string
    /** 原始请求体（未信任；字段用别名兜住常见命名）。 */
    body: unknown
}

/** epoch 秒/毫秒 → ISO；其他字符串原样交给 `buildTrigger` 校验。 */
/**
 * 外部时间 → 规范 ISO。实现见 `dasep-common` 的 `toIsoTime`（数字按量纲判秒/毫秒，
 * 十位/十三位字符串同理，其余原样交给 `buildTrigger` 校验）。
 */
const toIso = toIsoTime

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function pick(body: Record<string, unknown>, ...keys: readonly string[]): unknown {
    for (const key of keys) {
        const value = body[key]
        if (value !== undefined && value !== null && value !== '') return value
    }
    return undefined
}

/** 允许的字段别名在文档里写明（§17）：接一个新系统时改的是它的映射，不是这里的代码。 */
function asSeq(value: unknown): number | undefined {
    const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined
}

/**
 * 通用 webhook 信封 → 事件。
 *
 * 规范字段：`eventId|id`、`at|occurredAt|timestamp|ts`、`thread|threadId|deviceId|device|line|objectId`、
 * `text|message|summary|title|content`、`actor|actorId|account`、`human`、`addressed`、`seq`、`url`、`meta`。
 *
 * `feed` 不合法是**接线错误**（不是数据错误）→ 直接抛：路由配置里写错了，越早炸越好。
 */
export function webhookSourceEvent(input: WebhookIngestInput): SourceEventInput {
    const feed = input.feed.trim().toLowerCase()
    if (!FEED_RE.test(feed)) throw new Error(`webhook feed 必须是 /${FEED_RE.source}/：收到「${input.feed}」`)
    const body = asRecord(input.body)
    const seq = asSeq(pick(body, 'seq', 'sequence'))
    const eventIdRaw = pick(body, 'eventId', 'id', 'alarmId', 'traceId')
    const meta = { ...asRecord(body['meta']), ...(seq === undefined ? {} : { seq }) }
    const addressed = pick(body, 'addressed')
    return {
        source: `webhook:${feed}`,
        eventId: eventIdRaw === undefined ? '' : String(eventIdRaw),
        at: toIso(pick(body, 'at', 'occurredAt', 'timestamp', 'ts', 'time')),
        text: String(pick(body, 'text', 'message', 'summary', 'title', 'content') ?? ''),
        actorId: String(pick(body, 'actor', 'actorId', 'account', 'sender') ?? `feed:${feed}`),
        // webhook 默认**不是人**写的：告警来自设备，最多 inferred（除非推送账号被列进 bot 名单，
        // 或者 payload 明确 human:true —— 那代表人已经在系统里点了「处理」）。
        human: body['human'] === true,
        ...(addressed === 'mention' || addressed === 'direct' ? { addressed } : {}),
        thread: {
            source: `webhook:${feed}`,
            id: String(pick(body, 'thread', 'threadId', 'deviceId', 'device', 'line', 'objectId') ?? ''),
        },
        ...(seq === undefined ? {} : { seq }),
        ...(pick(body, 'url') === undefined ? {} : { url: String(pick(body, 'url')) }),
        meta,
    }
}

/* ── 来源适配器：界面手动建单 ──────────────────────────────────────────── */

/**
 * 前端「新建工单」。话题 = 团队（团队工作台里建的）或 `panel`（全局面板）。
 * 人在界面上明说要干这件事 → `direct`，Policy 给 explicit，不受接单模式限制。
 */
export interface UiSourceInput {
    panelId: string
    at: string
    text: string
    userId: string
    userName?: string
    teamId?: string
    seq?: number
}

export function uiSourceEvent(input: UiSourceInput): SourceEventInput {
    const threadId = (input.teamId ?? input.panelId).trim()
    return {
        source: 'ui',
        eventId: input.panelId,
        at: input.at,
        text: input.text,
        actorId: input.userId,
        human: true,
        addressed: 'direct',
        thread: { source: 'ui', id: threadId },
        ...(input.seq === undefined ? {} : { seq: input.seq }),
        meta: { panelId: input.panelId, ...(input.userName === undefined ? {} : { userName: input.userName }) },
    }
}

/* ── 来源开关（SourceScope） ───────────────────────────────────────────── */

/**
 * 来源层开关：**听不听**这条来源（Policy 判的是**接不接**，两件事）。
 *
 * 关掉的来源仍然会被 `Intake.receive` 存下来并记 `filtered` 去向 —— 这正是要的：
 * 事后能回答「这条告警我们当时为什么没动」，而不是一片空白。
 */
export interface TicketSourceScopeConfig {
    /** 关闭的来源（精确 key 或家族名都认）。缺省全部开启。 */
    readonly disabled?: readonly string[]
    /** 额外「收全量消息」的来源（未点名也进评估）；webhook 家族自带。 */
    readonly receiveAll?: readonly string[]
}

export function createTicketSourceScope(config: TicketSourceScopeConfig = {}): SourceScope {
    const disabled = new Set(config.disabled ?? [])
    const receiveAll = new Set(config.receiveAll ?? [])
    return {
        scope(input): ScopeResult {
            const family = sourceFamily(input.source)
            if (disabled.has(input.source) || disabled.has(family)) {
                return { listened: false, reason: 'sourceDisabled' }
            }
            // observed = 「不点名的话也听」：webhook 没有发信人，只能全收；群聊/IM 默认只收点名。
            const observed = family === 'webhook' || receiveAll.has(input.source) || receiveAll.has(family)
            return { listened: true, observed, row: family }
        },
    }
}

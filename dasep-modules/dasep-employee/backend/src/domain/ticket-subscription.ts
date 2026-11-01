/**
 * 工单订阅与回流的安全契约（第 8 步）—— 纯判定，零 I/O。
 *
 * ## 这一层要回答的问题
 *
 * 「后续消息绕过 Eval 直达 Worker」是上游的正常设计（`Thread.subscriptions` 命中即投递，
 * 不必再评估一次「要不要接」），但正因为绕过了 Eval，它就绕过了**唯一产生授权的地方**。
 * 于是必须显式回答三件事，否则「绕过 Eval」会变成「绕过授权」：
 *
 * 1. 这条消息能进吗？（工单是否已结束、是否被人叫停、原授权是否还成立）
 * 2. 它能带来**新的**授权吗？（不能 —— 授权只在 accept 那一刻产生）
 * 3. 订阅关系本身能被改吗？（改订阅不产生授权，但它决定「以后哪些消息能进来」）
 *
 * 三条硬断言（方案 §9）在这份文件里的落点：
 *
 * | 断言 | 这里的部分 | 另一道防线 |
 * |---|---|---|
 * | ① Mandate 不可变 | `mandateFingerprint`（写前比对） | DB 触发器 + UPSERT 保留旧值 |
 * | ② ended 禁止新建 Assignment | `canStartAssignment` | 仓储 `saveAssignments` 前比对旧 id 集合 |
 * | ③ 回流不得提升授权等级 | `judgeFollow` 的 `attach` 分支 | 装配层在 `engine.attach` 前后做指纹比对 |
 *
 * ## 为什么「强度」不能靠刷新
 *
 * 一个很自然的错法：人又说了句话 → 重新走一遍 gate → 拿到 `explicit` → 覆盖工单的 Mandate。
 * 那等于「谁在群里多喊一句，谁的工单就从观察模式变成自动执行」。
 * 授权是**那一刻**的快照，改它的唯一合法方式是**新的 accept**（新工单）。
 *
 * 所以回流消息的强度一律**截到 Mandate 上限**：消息照进（worker 会看到，可以据此问人），
 * 但 `effective` 不会高于原授权。越权的那部分记成 `downgraded`，进审计。
 */
import { liveTicket, type Mandate, type Reason, type Strength, type Ticket, type Trigger } from './ticket-core/index.ts'

/* ── 强度偏序 ──────────────────────────────────────────────────────────── */

/**
 * 强度的序：`inferred` < `explicit`。
 *
 * 只有两档，所以用表而不是比较运算符 —— 将来加第三档（比如 `policy` 级）时，
 * 所有用 `>` / `>=` 比较字符串的地方都会**静默出错**（`'policy' > 'inferred'` 恒真），
 * 而查表会在编译期就报缺键。
 */
export const STRENGTH_RANK: Readonly<Record<Strength, number>> = { inferred: 0, explicit: 1 }

/** 两者中较弱的一个。 */
export function weakerStrength(a: Strength, b: Strength): Strength {
    return STRENGTH_RANK[a] <= STRENGTH_RANK[b] ? a : b
}

/** `a` 是否严格强于 `b`。 */
export function strengthExceeds(a: Strength, b: Strength): boolean {
    return STRENGTH_RANK[a] > STRENGTH_RANK[b]
}

/* ── Mandate 指纹 ──────────────────────────────────────────────────────── */

/**
 * Mandate 的稳定指纹（键排序后序列化）。
 *
 * 不能直接用 `JSON.stringify(mandate)` 比对：对象键序取决于构造顺序，
 * 同一份授权经一次「读库 → 改别的字段 → 写回」就可能变成另一种键序 ——
 * 那时的报错是「授权被改了」，而实际上一个字都没变（假警报比漏报更能让人关掉断言）。
 *
 * 也没有用哈希：指纹只在**同一进程内做前后比对**，不需要跨进程稳定，原串更好排障。
 */
export function mandateFingerprint(mandate: Mandate): string {
    return stableJson(mandate)
}

/** 递归按键名排序的 JSON 序列化（数组保序：`threads` / `rules` 的顺序是有意义的）。 */
function stableJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
    if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
}

/* ── 回流动作 ──────────────────────────────────────────────────────────── */

/**
 * 一次对已有工单的订阅/回流动作。
 *
 * - `bind`：让工单跟随一个话题（`own` = 这个工单开的，如它自己提的 PR）；
 * - `context`：工单的执行者发现某话题相关，只读跟随（不把它的话当自己的活）；
 * - `attach`：把一条已存在的事件**直接投给**这个工单（绕过 Eval 的那条路）；
 * - `close`：话题关闭（PR 合并），据此决定工单是否收尾；
 * - `unbind`：退订一个话题。
 */
export type FollowAction =
    | { readonly kind: 'bind'; readonly own: boolean }
    | { readonly kind: 'context' }
    | { readonly kind: 'attach'; readonly trigger: Trigger }
    | { readonly kind: 'close'; readonly outcome: 'merged' | 'closed'; readonly at: string }
    | { readonly kind: 'unbind' }

/** 拒绝码。全部**可读**：装配层把它写进日志与问询，人要知道「为什么这条没进去」。 */
export type FollowRefusalCode =
    /** 工单不存在（可能已被删、或调用方持有过期 id）。 */
    | 'ticketUnknown'
    /** 工单已结束，而 bind / context 只对进行中的工单有意义。 */
    | 'ticketEnded'
    /** 人叫停的工单不再接收任何消息（撤销授权）。 */
    | 'ticketStopped'
    /** 原 Mandate 按今天的策略已不成立（员工离职、名单变更、规则被关）。 */
    | 'mandateRevoked'

export type FollowVerdict =
    | {
        readonly allowed: true
        /** 本次动作实际生效的强度（只有 `attach` 有）。 */
        readonly strength?: Strength
        /**
         * 事件强度被截到 Mandate 上限：越权的那部分没有生效。
         * 不是拒绝 —— 消息照进，只是不带来更大权限，调用方必须记审计。
         */
        readonly downgraded?: { readonly requested: Strength; readonly effective: Strength }
    }
    | { readonly allowed: false; readonly code: FollowRefusalCode; readonly reason: Reason }

export interface FollowInput {
    readonly action: FollowAction
    /** 动作的目标工单；`close` / `unbind` 是话题级动作，不需要。 */
    readonly ticket?: Ticket
    /**
     * 原授权是否仍成立（`Policy.revalidate`）。
     *
     * 必传而不是可选：漏传就等于「默认通过」，而这条校验正是防「离职员工的工单被一句话续命」的那道闸。
     */
    readonly revalidate: (mandate: Mandate) => boolean
}

/**
 * 判定一次回流动作。
 *
 * 顺序有意：先看「人在不在、工单还活着吗」（便宜且确定），再看授权是否仍成立（涉及策略快照），
 * 最后才谈强度。反过来会让「人已叫停」的工单先拿到一个「强度被截断」的成功结论。
 */
export function judgeFollow(input: FollowInput): FollowVerdict {
    const { action } = input

    // 话题级动作不涉及某张工单的授权：关闭/退订只会**收缩**范围，不可能扩权。
    if (action.kind === 'close' || action.kind === 'unbind') return { allowed: true }

    const ticket = input.ticket
    if (ticket === undefined) return refuse('ticketUnknown', '工单不存在')
    if (ticket.ended?.by === 'human') return refuse('ticketStopped', '人已叫停这张工单，它不再接收任何消息')

    const ended = !liveTicket(ticket)
    // 已结束的工单可以让新消息把它唤醒（上游 `wake`），但它只能恢复原授权，不能新开订阅。
    if (ended && action.kind !== 'attach') return refuse('ticketEnded', '工单已结束，不能再订阅新话题')

    // 首次接受时 Mandate 已快照；这里重校验的是「今天还成不成立」，不是「今天能不能更强」。
    if (!input.revalidate(ticket.mandate)) {
        return refuse('mandateRevoked', '原授权按当前策略已失效（员工不在岗、名单变更或规则被关）')
    }

    if (action.kind !== 'attach') return { allowed: true }

    // 回流事件不得提升授权等级：消息照进，权限不涨。
    const requested = strengthOf(action.trigger)
    const effective = weakerStrength(requested, ticket.mandate.strength)
    return strengthExceeds(requested, effective)
        ? { allowed: true, strength: effective, downgraded: { requested, effective } }
        : { allowed: true, strength: effective }
}

function refuse(code: FollowRefusalCode, text: string): FollowVerdict {
    return { allowed: false, code, reason: { code, values: { text } } }
}

/**
 * 事件自身的强度。
 *
 * 上游 `Trigger` 上没有 strength 字段（强度是 gate 的产物，挂在 `Evaluation` / `Mandate` 上），
 * 所以这里只能从「是不是真人」与「有没有点到具体工单」推：
 * - 非真人（机器人、CI、主会话的注记）→ 最多 inferred；
 * - 真人**在指名道姓地说话**（`addressed` 有值）→ explicit；
 * - 真人没点名（比如在话题里随口补一句）→ inferred。
 *
 * 这个推断**只用于**「回流时会不会越权」，不参与建单 —— 建单的强度永远来自 `Policy.gate`。
 * 少判（把 explicit 判成 inferred）的后果是「消息照进、权限不涨」，安全；
 * 多判的后果是「权限涨了」，所以宁可少判。
 */
export function strengthOf(trigger: Trigger): Strength {
    if (!trigger.human) return 'inferred'
    return trigger.addressed !== undefined ? 'explicit' : 'inferred'
}

/* ── 断言 ②：ended 不得新建 Assignment ────────────────────────────────── */

/**
 * 这张工单现在允许启动新的派工吗。
 *
 * 已结束的工单**可以**被人的新消息唤醒（上游 `wake` 会先 `delete ticket.ended` 再建派工），
 * 所以判据不是「历史上结束过没有」，而是**此刻**它还带着 ended。
 * 带着 ended 却新建派工，那一次派工永远不会有人收尾 —— 工单会卡在「执行中」直到看门狗判它失败。
 *
 * ⚠️ 这只是**纯逻辑版**，它看得见的只有传入的那个对象，所以挡不住「绕过 Engine、
 * 拿着过期副本直接写仓储」的路径。真正的硬闸在 `SqliteTicketRepositories.saveAssignments`：
 * 那里按**数据库里的旧派工 id 集合**比对，新增 id 即拒绝（迁移脚本、运维手改都会撞上）。
 */
export function canStartAssignment(ticket: Pick<Ticket, 'ended'>): FollowVerdict {
    if (ticket.ended?.by === 'human') return refuse('ticketStopped', '人已叫停这张工单，不能新建派工')
    if (ticket.ended !== undefined) {
        return refuse('ticketEnded', `工单已结束（${ticket.ended.outcome}），不能新建派工`)
    }
    return { allowed: true }
}

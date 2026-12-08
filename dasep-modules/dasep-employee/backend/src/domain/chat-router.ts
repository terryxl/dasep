/**
 * 聊天室协作任务（S26）—— 消息分派纯函数。
 *
 * 语义（用户拍板）：
 *   - 含 `@员工名/昵称` → 定向指派（每个被点名员工落板 1 个任务 + 定向投喂）；
 *   - **不含 @、但直接把名字/昵称放在句首**（2026-10-30 用户口径：
 *     「在群聊与团队中直接喊名字，譬如：小丽，你这个任务怎么样了？」；
 *     2026-11-08 收紧：昵称/名字必须位于**句首**才算唤醒）
 *     → 同样只由该员工接话/落板，等价于 `@小丽`；正文中间顺带提到名字不再算点名；
 *   - 两者都没有 → 投喂团队 Lead（kind='task-intent'），由 Lead 分析决策。
 * 本文件只做确定性的文本解析与名单匹配，不碰存储/LLM。
 */

/** 提取 `@名字` 片段：@ 前不得是 @（排除 `@@名`）；@ 后至少一个词字符。
 *  ⚠️ 贪婪会连吞 @ 名后的连续中文（`@Lead确认预算` → 片段 `Lead确认预算`），
 *  因此解析用**最长前缀匹配** roster 名（见 parseMentions）。邮箱 `a@b.com` 的 `@b`
 *  同样会提取，但 roster 无 `b` → 忽略。 */
const MENTION_RE = /(?<!@)@([\p{L}\p{N}_-]+)/gu

/** roster 名字引用（S9 RosterNameClaim 的最小子集：name → 员工 UUID）。 */
export interface ChatMentionTarget {
    name: string
    employeeId: string
    /**
     * true = 由**显式 `@`** 命中；false/缺省 = 裸称呼命中（直接喊名字/昵称）。
     *
     * 为什么要分：用户口径「@ 优先于昵称」——`@小丽 让小明也看下` 里 `小丽` 是点名、
     * `小明` 只是正文提到的名字，不能当成「一次 @ 了两个人」被多目标拦截吞掉需求。
     */
    explicit?: boolean
}

/** 参与点名解析的 roster 项：名字必填，昵称可空（2026-10-30 起昵称也能点名）。 */
export interface ChatMentionRosterEntry {
    name: string
    nickname?: string | null
    id: string
}

/**
 * 提取消息里点到的员工：
 *   ① `@名字` / `@昵称` —— 每个 @ 片段按名字/昵称**最长前缀**匹配
 *      （`@线下推广专员 干活` → 线下推广专员；`@Lead确认预算` → Lead）；
 *   ② **裸称呼**（无 @）—— 名字/昵称必须出现在**句首**（仅允许前导空白）才算点名：
 *      `小丽，在不在？` / `小丽在不在` / `小丽 帮我看下` → 只由小丽接话（等价 @小丽）。
 *      ⚠️ 2026-11-08 用户口径「昵称必须放到句首才能唤醒」：旧实现要求别名**后面**
 *      也不能是中文，导致 `小丽在不在`（昵称后紧跟动词「在」）匹配失败 → 没唤醒小丽、
 *      消息被错投给 Lead；同时 `麻烦小丽看下` 这类句中提及又会误命中。改成句首锚定后
 *      两头都收口：位置严格（只认句首），但别名后不再设字符边界（中文可直接跟动词）。
 *      长名字优先，避免短前缀抢长名字；
 *   ③ 非团队成员名 / `@@名` / 邮箱 `a@b.com` 忽略；重复去重保序（先 @ 后裸称呼）。
 *      显式 `@` 不受句首限制：句中 `@小丽` 依旧是明确指派。
 */
/**
 * 提取「@ 了但花名册里找不到」的名字（2026-12-04）。
 *
 * 为什么要单独看：`parseMentions` 为了安全会忽略不在册的名字，但 Lead 意图消费者此前
 * 直接取 `mentions[0]` 派活 —— 于是「@前端开发工程师（尚未入职）」被忽略后，
 * 同一句里的「@回归用例整理员」就成了替罪羊，H5 开发被派给 QA。
 * 找到这种名字 ⇒ 说明「真正想派的人不在册」，必须交真人选人/建人，不许顺位抓人。
 */
const COLLECTIVE_MENTIONS: readonly string[] = ['所有人', '全员', '全体', '大家', '团队', '群', 'all', 'everyone']

/**
 * 单个 `@` 片段 ↔ 花名册别名匹配 —— `parseMentions` 与 `unresolvedMentionLabels` 共用，
 * 判据单一真源（两边判定不一致会出现「解析成功但仍被当成未解析」的鬼畜回执）。
 *
 * ① 正向最长前缀 `frag.startsWith(alias)`：保留旧行为，`@Lead确认预算` → `Lead`；
 * ② 反向**截断补全** `alias.startsWith(frag)`：2026-12-08 新增。真人打字常漏字
 *    （实机 `@前端开发工程` 少一个「师」），旧实现单向前缀匹配不上 → mentions 空 →
 *    L0 落 router → 消息被管家接手建新任务，与「@ 了就不该管家接」的口径冲突。
 *    两道防误配闸门：
 *      - frag 至少 2 字：挡邮箱 `a@b.com` 的单字母 `@b`，也挡 `@小` 这类过短写法；
 *      - **仅唯一命中**才补全：花名册同时有「前端开发工程师 / 前端开发工程师助理」时
 *        `@前端开发工程` 不猜，交给 unresolvedMentionLabels 提示真人补全。
 *
 * @param aliases 已去重、按长度降序的别名数组（两个调用方都保证此序）
 */
function matchRosterAlias(frag: string, aliases: readonly string[]): string | null {
    // ① 正向：aliases 已按长度降序 → find 即最长前缀（含全等）。
    const forward = aliases.find((a) => frag.startsWith(a))
    if (forward !== undefined) return forward
    // ② 反向补全：短片段不猜；多候选不猜。
    if (frag.length < 2) return null
    const candidates = aliases.filter((a) => a.startsWith(frag))
    return candidates.length === 1 ? candidates[0]! : null
}

export function unresolvedMentionLabels(text: string, roster: readonly ChatMentionRosterEntry[]): string[] {
    const aliases = [...new Set(roster
        .flatMap((r) => [r.name, r.nickname ?? ''])
        .map((s) => s.trim())
        .filter((s) => s !== ''))]
        .sort((a, b) => b.length - a.length)
    if (aliases.length === 0) return []
    const out: string[] = []
    for (const m of text.matchAll(MENTION_RE)) {
        const idx = m.index ?? 0
        // 邮箱 `a@b.com`：@ 前是字母/数字，不是点名。
        if (idx > 0 && /[\p{L}\p{N}]/u.test(text[idx - 1] as string)) continue
        const frag = m[1] as string
        if (COLLECTIVE_MENTIONS.includes(frag)) continue
        if (matchRosterAlias(frag, aliases) !== null) continue
        if (!out.includes(frag)) out.push(frag)
    }
    return out
}

export function parseMentions(text: string, roster: readonly ChatMentionRosterEntry[]): ChatMentionTarget[] {
    /** 别名（名字与昵称）→ 员工 id。 */
    const aliasToId = new Map<string, string>()
    for (const r of roster) {
        const name = r.name.trim()
        if (name !== '' && !aliasToId.has(name)) aliasToId.set(name, r.id)
        const nick = (r.nickname ?? '').trim()
        if (nick !== '' && !aliasToId.has(nick)) aliasToId.set(nick, r.id)
    }
    if (aliasToId.size === 0) return []
    // 最长名优先（`线下推广` 与 `线下推广专员` 并存时匹配更长的）。
    const names = [...aliasToId.keys()].sort((a, b) => b.length - a.length)
    const seenIds = new Set<string>()
    const out: ChatMentionTarget[] = []
    const push = (label: string, employeeId: string, explicit: boolean) => {
        if (seenIds.has(employeeId)) return
        seenIds.add(employeeId)
        out.push({ name: label, employeeId, explicit })
    }

    // ① 显式 @（含 2026-12-08 截断补全：@前端开发工程 → 前端开发工程师）
    const seenNames = new Set<string>()
    for (const m of text.matchAll(MENTION_RE)) {
        const frag = m[1] as string
        const name = matchRosterAlias(frag, names)
        if (name === null || seenNames.has(name)) continue
        seenNames.add(name)
        push(name, aliasToId.get(name)!, true)
    }

    // ② 裸称呼（无 @）：只认**句首**的名字 / 昵称（2026-11-08 用户口径）。
    //    去掉旧的「后不能跟中文」边界：`小丽在不在` 曾被挡掉，叫了昵称却唤醒管家；
    //    同时 `麻烦小丽看下` 这类正文顺带提及也不再误算一次点名（要叫人请放句首或显式 @）。
    //    names 已按长度降序 → 句首同时命中长短别名时优先更长的那个。
    const head = text.trimStart()
    for (const alias of names) {
        const employeeId = aliasToId.get(alias)!
        if (seenIds.has(employeeId)) continue
        if (!head.startsWith(alias)) continue
        push(alias, employeeId, false)
        break // names 已按长度降序：句首只认最长命中的那个别名，短前缀不能再点第二个人
    }

    return out
}

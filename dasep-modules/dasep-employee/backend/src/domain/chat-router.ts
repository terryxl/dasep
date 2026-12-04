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

export function unresolvedMentionLabels(text: string, roster: readonly ChatMentionRosterEntry[]): string[] {
    const aliases = roster
        .flatMap((r) => [r.name, r.nickname ?? ''])
        .map((s) => s.trim())
        .filter((s) => s !== '')
    if (aliases.length === 0) return []
    const out: string[] = []
    for (const m of text.matchAll(MENTION_RE)) {
        const idx = m.index ?? 0
        // 邮箱 `a@b.com`：@ 前是字母/数字，不是点名。
        if (idx > 0 && /[\p{L}\p{N}]/u.test(text[idx - 1] as string)) continue
        const frag = m[1] as string
        if (COLLECTIVE_MENTIONS.includes(frag)) continue
        if (aliases.some((a) => frag.startsWith(a))) continue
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

    // ① 显式 @
    const seenNames = new Set<string>()
    for (const m of text.matchAll(MENTION_RE)) {
        const frag = m[1] as string
        for (const name of names) {
            if (!frag.startsWith(name) || seenNames.has(name)) continue
            seenNames.add(name)
            push(name, aliasToId.get(name)!, true)
            break // 一个 @ 片段只认一个名字（避免前缀级联）
        }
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

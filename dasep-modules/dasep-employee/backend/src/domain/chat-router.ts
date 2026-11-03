/**
 * 聊天室协作任务（S26）—— 消息分派纯函数。
 *
 * 语义（用户拍板）：
 *   - 含 `@员工名/昵称` → 定向指派（每个被点名员工落板 1 个任务 + 定向投喂）；
 *   - **不含 @、但直接喊了名字或昵称**（2026-10-30 用户口径：
 *     「在群聊与团队中直接喊名字，譬如：小丽，你这个任务怎么样了？」）
 *     → 同样只由该员工接话/落板，等价于 `@小丽`；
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

/** 正则元字符转义（名字里可能出现 `.` `(` 之类）。 */
function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 提取消息里点到的员工：
 *   ① `@名字` / `@昵称` —— 每个 @ 片段按名字/昵称**最长前缀**匹配
 *      （`@线下推广专员 干活` → 线下推广专员；`@Lead确认预算` → Lead）；
 *   ② **裸称呼**（无 @）—— 直接喊名字/昵称也算点名：`小丽，你这个任务怎么样了？`
 *      → 只由小丽接话（等价 @小丽）。边界要求：前后都不是字母/数字/下划线/中文，
 *      避免「小推荐」这类词误命中；长名字优先，避免短前缀抢长名字；
 *   ③ 非团队成员名 / `@@名` / 邮箱 `a@b.com` 忽略；重复去重保序（先 @ 后裸称呼）。
 */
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

    // ② 裸称呼（无 @）：名字 / 昵称作为独立词出现即算点名（「小丽，这个任务怎么样了？」）
    for (const alias of names) {
        const employeeId = aliasToId.get(alias)!
        if (seenIds.has(employeeId)) continue
        const re = new RegExp(`(?<![\\p{L}\\p{N}_@])${escapeRe(alias)}(?![\\p{L}\\p{N}_])`, 'u')
        if (re.test(text)) push(alias, employeeId, false)
    }

    return out
}

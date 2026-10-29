/**
 * 聊天室协作任务（S26）—— 消息分派纯函数。
 *
 * 语义（用户拍板）：真人聊天室消息
 *   - 含 `@员工名` → 定向指派（每个被@员工落板 1 个任务 + 定向投喂）；
 *   - 不含 @ → 投喂团队 Lead（kind='task-intent'），由 Lead 分析决策（回复含 @ 则指派，
 *     不含 @ 则为讨论）。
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
}

/** 提取消息中 @ 到的员工：每个 @ 片段按 roster 名**最长前缀**匹配
 * （`@线下推广专员 干活` → 线下推广专员；`@Lead确认预算` → Lead）；
 * 非团队成员名 / `@@名` / 邮箱 `a@b.com` 忽略；重复 @ 去重保序。 */
export function parseMentions(text: string, roster: readonly { name: string; id: string }[]): ChatMentionTarget[] {
    const nameToId = new Map<string, string>()
    for (const r of roster) {
        const name = r.name.trim()
        if (name !== '' && !nameToId.has(name)) nameToId.set(name, r.id)
    }
    if (nameToId.size === 0) return []
    // 最长名优先（`线下推广` 与 `线下推广专员` 并存时匹配更长的）。
    const names = [...nameToId.keys()].sort((a, b) => b.length - a.length)
    const seen = new Set<string>()
    const out: ChatMentionTarget[] = []
    for (const m of text.matchAll(MENTION_RE)) {
        const frag = m[1] as string
        for (const name of names) {
            if (!frag.startsWith(name) || seen.has(name)) continue
            seen.add(name)
            out.push({ name, employeeId: nameToId.get(name)! })
            break // 一个 @ 片段只认一个名字（避免前缀级联）
        }
    }
    return out
}

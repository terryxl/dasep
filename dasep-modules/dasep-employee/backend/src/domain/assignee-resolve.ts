/**
 * 缺人时的指派裁决（2026-12-05）：真人拒绝指定 → 管家从现有成员里挑最合适的人接管。
 *
 * 为什么单独一个文件：
 *  - 判据必须**确定性、可单测**（真人拒绝后不能再弹第二张卡让人选，否则等于没解决）；
 *  - `matching.ts` 已有打分器（语义标签 / 关键词 / 负载），这里只做「任务文本 → goal → 取第一名」
 *    的薄封装，不重写权重，避免与设置页的权重配置漂移；
 *  - 不碰 DB：候选由调用方（团队在职成员）传入，调用方负责排除 Lead 自己。
 *
 * 边界：无候选 / 全被排除 → undefined。调用方必须**明确失败**（不落 ownerId=null 的未分配任务）。
 */
import { pickEmployees, type MatchCandidate } from '../matching.js'

/** 打分所需的最小员工视图（EmployeeDetail / AssigneeCandidate 都满足）。 */
export interface AssigneeLike {
    id: string
    name: string
    role?: string | null
    persona?: string | null
    capabilityTags?: readonly string[]
}

/**
 * 按「本批任务标题 + 描述」挑一个最合适的人。
 *
 * @param tasks 本批任务（用全部标题拼成 goal，匹配器按 2-gram + 语义标签打分）
 * @param candidates 团队在职成员（调用方已排除 Lead 本人）
 * @param excludeIds 额外排除（如 Lead id，双保险）
 * @returns 第一名（id/name/reasons）；无候选返回 undefined
 */
export function pickBestAssigneeForTasks(
    tasks: readonly { title: string; description?: string | null }[],
    candidates: readonly AssigneeLike[],
    excludeIds: readonly string[] = [],
): { id: string; name: string; reasons: string[] } | undefined {
    const goal = tasks
        .map((t) => [t.title, t.description ?? ''].filter((s) => s.trim() !== '').join(' '))
        .join(' ')
        .trim()
    if (goal === '' || candidates.length === 0) return undefined
    const pool: MatchCandidate[] = candidates.map((e) => ({
        id: e.id,
        name: e.name,
        capabilityTags: [...(e.capabilityTags ?? [])],
        role: e.role ?? null,
        persona: e.persona ?? null,
        // 负载对所有人一致（同一批候选），不影响相对排序；真实负载由 matchTeamMemberForGoal 那条链算。
        activeTasks: 0,
        successRate: null,
    }))
    const picked = pickEmployees(goal, pool, { maxMembers: 1, excludeIds: [...excludeIds] })[0]
    return picked === undefined ? undefined : { id: picked.id, name: picked.name, reasons: picked.reasons }
}

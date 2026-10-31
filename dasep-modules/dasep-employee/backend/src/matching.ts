/**
 * 选人匹配（P4/S32）—— 从「全库在职员工」里挑最适合某个目标的 N 个人。
 *
 * ## 为什么需要
 * M3：`Team.routingPolicy` 此前是**死字段**（DAO 只做 `{}` 存取，全仓零消费点），
 * `capabilityAllowlist` 是**工具名**不是语义技能 —— 没有任何「谁适合干这件事」的依据，
 * Lead 组群只能靠模型瞎猜。本文件给出确定性打分：真人/Lead 可预期、可单测、可调权重。
 *
 * ## 落点约束（2026-10-29）
 * 员工的东西全部归 `dasep-modules/dasep-employee`：本文件**零 import**（同 collab-contract.ts），
 * 宿主与前端可直读；匹配只做纯计算，DAO 取数与统计由调用方注入（见 MatchCandidate）。
 *
 * ## 打分模型（权重集中在 MATCH_WEIGHTS，可调）
 * - **语义标签 0.4**：`capabilityTags` 与目标的词元命中率（最硬的信号，人工标注）；
 * - **职责关键词 0.3**：`role` + `persona` 文本命中率（标签缺失时的兜底信号）；
 * - **当前负载 0.2**：在办任务越少越高（`1 - active/LOAD_FULL`，封顶 0）；
 * - **近期成功率 0.1**：历史 completing 比例；无数据取中性 0.5（不因没历史被判死刑）。
 *
 * 三项缺失时的行为：**降级不打死** —— 标签为空则标签项 0 分，其余项照常参与；
 * 全空池返回空数组（调用方决定是报错还是报「无合适人选」）。
 */

/** 权重常量（和为 1；改这里即全局生效，单测按此断言）。 */
export const MATCH_WEIGHTS = {
    tags: 0.4,
    keyword: 0.3,
    load: 0.2,
    success: 0.1,
} as const

/** 打分权重的宽类型（模块设置 employeeModule.match 覆写时用；运行时只要求数字）。 */
export interface MatchWeights {
    tags: number
    keyword: number
    load: number
    success: number
}

/** 负载满分基准：在办任务 ≥ 这个值 → 负载项 0 分。 */
export const LOAD_FULL = 5

/** 无历史数据时的中性成功率（不惩罚新员工）。 */
export const NEUTRAL_SUCCESS_RATE = 0.5

/** 选型策略：`capability-match`（默认，综合打分）/ `least-loaded`（只看空闲）/ `round-robin`（轮转均摊）。 */
export type MatchStrategy = 'capability-match' | 'least-loaded' | 'round-robin'

/** 候选员工（调用方从 DAO 组装；统计值缺失传 0 / null 即可，函数内做降级）。 */
export interface MatchCandidate {
    id: string
    name: string
    /** 语义技能标签（P1 加的 dasep_employee.capability_tags）。 */
    capabilityTags: readonly string[]
    role: string | null
    persona: string | null
    /** 在办任务数（pending+in_progress；0 = 完全空闲）。 */
    activeTasks: number
    /** 近期成功率 0..1；null = 无历史（取中性）。 */
    successRate?: number | null
}

/** 单个候选的打分结果（reasons 给真人/模型看，审计可留痕）。 */
export interface MatchScore {
    id: string
    name: string
    /** 综合分 0..1（保留 4 位，避免浮点噪声进日志）。 */
    score: number
    /** 可读理由（各项命中情况，按权重顺序）。 */
    reasons: string[]
}

/** 目标文本切词：中文 2-gram 滑窗 + 英文/数字词（无分词库时的确定解，可单测）。 */
export function tokenizeGoal(goal: string): string[] {
    const out: string[] = []
    const src = goal.toLowerCase()
    // 英文/数字词
    for (const m of src.matchAll(/[a-z0-9][a-z0-9_-]*/g)) out.push(m[0])
    // 中文：每 2 字滑窗（"内容运营" → 内容/容运/运营），覆盖复合词
    for (const m of src.matchAll(/[\u4e00-\u9fa5]+/g)) {
        const seg = m[0]
        if (seg.length === 1) {
            out.push(seg)
            continue
        }
        for (let i = 0; i + 2 <= seg.length; i += 1) out.push(seg.slice(i, i + 2))
    }
    return [...new Set(out)].filter((t) => t !== '')
}

/** 词元命中率：命中数 / 词元数（无词元 → 0）。命中判定=双向包含（"运营" 命中 "内容运营"）。 */
function hitRate(tokens: readonly string[], haystack: string): number {
    if (tokens.length === 0 || haystack === '') return 0
    const lower = haystack.toLowerCase()
    let hit = 0
    for (const t of tokens) {
        if (t.length >= 2 && (lower.includes(t) || t.includes(lower))) hit += 1
    }
    return hit / tokens.length
}

/** 多项文本的命中率取最大值（标签/role/persona 各自独立算，不求平均——一处强命中即可）。 */
function bestHitRate(tokens: readonly string[], texts: readonly (string | null)[]): number {
    let best = 0
    for (const t of texts) {
        if (t === null || t === '') continue
        const r = hitRate(tokens, t)
        if (r > best) best = r
    }
    return best
}

/** 负载分：越空闲越高（activeTasks ≥ loadFull → 0）。loadFull 可配（缺省常量）。 */
export function loadScore(activeTasks: number, loadFull: number = LOAD_FULL): number {
    if (!Number.isFinite(activeTasks) || activeTasks <= 0) return 1
    return Math.max(0, 1 - activeTasks / Math.max(1, loadFull))
}

/** 综合打分（单候选）。纯函数：同输入必同输出，便于单测与审计复现。 */
export function scoreEmployee(
    goal: string,
    candidate: MatchCandidate,
    weights: MatchWeights = MATCH_WEIGHTS,
    loadFull: number = LOAD_FULL,
): MatchScore {
    const tokens = tokenizeGoal(goal)
    const tagTexts = candidate.capabilityTags.filter((t) => t !== '')
    const tagRate = tagTexts.length === 0 ? 0 : Math.max(...tagTexts.map((t) => hitRate(tokens, t)))
    const kwRate = bestHitRate(tokens, [candidate.role, candidate.persona])
    const load = loadScore(candidate.activeTasks, loadFull)
    const rate = candidate.successRate === undefined || candidate.successRate === null ? NEUTRAL_SUCCESS_RATE : Math.max(0, Math.min(1, candidate.successRate))
    const score = round4(tagRate * weights.tags + kwRate * weights.keyword + load * weights.load + rate * weights.success)

    const reasons: string[] = []
    if (tagRate > 0) reasons.push(`标签命中 ${(tagRate * 100).toFixed(0)}%（${tagTexts.join('/')}）`)
    else reasons.push('无语义标签命中')
    if (kwRate > 0) reasons.push(`职责/人设关键词命中 ${(kwRate * 100).toFixed(0)}%`)
    reasons.push(`在办 ${candidate.activeTasks} 个任务（负载分 ${load.toFixed(2)}）`)
    reasons.push(candidate.successRate === undefined || candidate.successRate === null ? '成功率无历史（取中性）' : `近期成功率 ${(rate * 100).toFixed(0)}%`)
    return { id: candidate.id, name: candidate.name, score, reasons }
}

function round4(n: number): number {
    return Math.round(n * 10000) / 10000
}

/** 选型入参。 */
export interface PickOptions {
    /** 策略（缺省 capability-match）。 */
    strategy?: MatchStrategy
    /** 取前 N 个（缺省 3）。 */
    maxMembers?: number
    /** 排除的 id（组群时排除 Lead 自己、已在本团队的成员）。 */
    excludeIds?: readonly string[]
    /** round-robin 轮转游标（上次选到的位置；缺省 0）。 */
    cursor?: number
    /** 打分权重覆写（缺省 MATCH_WEIGHTS；模块设置 employeeModule.match 由 matcher 传入）。 */
    weights?: MatchWeights
    /** 负载满分基准覆写（缺省 LOAD_FULL）。 */
    loadFull?: number
}

/** 按策略从候选池挑人（返回按策略排序的前 N 个；池空 → 空数组）。 */
export function pickEmployees(
    goal: string,
    pool: readonly MatchCandidate[],
    options: PickOptions = {},
): MatchScore[] {
    const exclude = new Set(options.excludeIds ?? [])
    const candidates = pool.filter((c) => !exclude.has(c.id))
    if (candidates.length === 0) return []
    const n = Math.max(1, options.maxMembers ?? 3)
    const w = options.weights ?? MATCH_WEIGHTS
    const lf = options.loadFull ?? LOAD_FULL

    if (options.strategy === 'least-loaded') {
        // 只按空闲度排（不看匹配度）：适合「谁有空谁上」的派单策略。
        return candidates
            .map((c) => scoreEmployee(goal, c, w, lf))
            .map((s, i) => ({ s, load: loadScore(candidates[i]!.activeTasks, lf) }))
            .sort((a, b) => b.load - a.load || b.s.score - a.s.score)
            .slice(0, n)
            .map((x) => x.s)
    }
    if (options.strategy === 'round-robin') {
        // 先按综合分排，再从 cursor 处轮转取（保证均摊，同时不把完全不合适的人排前面）。
        const ranked = candidates.map((c) => scoreEmployee(goal, c, w, lf)).sort((a, b) => b.score - a.score)
        const start = Math.max(0, options.cursor ?? 0) % ranked.length
        const rotated = [...ranked.slice(start), ...ranked.slice(0, start)]
        return rotated.slice(0, n)
    }
    return candidates
        .map((c) => scoreEmployee(goal, c, w, lf))
        .sort((a, b) => b.score - a.score)
        .slice(0, n)
}

/**
 * 从 `Team.routingPolicy`（此前是死字段，P4 首次消费）解析出选型偏好。
 *
 * 约定键（全可选，未知/类型不符 → 回落默认）：
 * - `strategy`：见 MatchStrategy；
 * - `maxMembers`：正整数；
 * - `excludeTags`：字符串数组 —— 带这些标签的员工不进候选（如把 Lead 类排除掉）。
 */
export function policyOf(routingPolicy: Record<string, unknown> | undefined | null): {
    strategy: MatchStrategy
    maxMembers: number
    excludeTags: readonly string[]
} {
    const raw = routingPolicy ?? {}
    const strategy = raw.strategy
    const maxMembers = raw.maxMembers
    const excludeTags = raw.excludeTags
    return {
        strategy:
            strategy === 'least-loaded' || strategy === 'round-robin' || strategy === 'capability-match'
                ? strategy
                : 'capability-match',
        maxMembers: typeof maxMembers === 'number' && Number.isInteger(maxMembers) && maxMembers > 0 && maxMembers <= 32 ? maxMembers : 3,
        excludeTags: Array.isArray(excludeTags) ? excludeTags.filter((t): t is string => typeof t === 'string') : [],
    }
}

/** 候选是否应被策略排除（带 excludeTags 中任一标签）。 */
export function excludedByTags(candidate: MatchCandidate, excludeTags: readonly string[]): boolean {
    if (excludeTags.length === 0) return false
    const tags = candidate.capabilityTags.map((t) => t.toLowerCase())
    return excludeTags.some((t) => tags.includes(t.toLowerCase()))
}

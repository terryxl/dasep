/**
 * S15 TaskRouter 纯函数 —— 目标解析 → 子任务计划（确定性拆解，不依赖 LLM）。
 *
 * 解析策略（可测、确定）：
 *   - 按行 / 编号（1. 2. 3. / 1）2）3）/ ①②③） / 分号 / 顿号 拆分目标文本；
 *   - 单段无分隔 → 单任务；
 *   - 去空行、去重复、去纯编号壳；
 *   - 长任务（>120 字）保留原样单条（不自动截断，宁缺毋错）。
 *
 * 产出：子任务标题列表（顺序即建议执行序：TaskRouter 创建任务时按序连 blockedBy 成 DAG；
 * 并行模式由调用方决定不连依赖）。AI 级语义拆解归 S17 端到端（接模型后此处可替换为 LLM 解析）。
 */
export interface GoalTaskItem {
    title: string
    description: string | null
}

/** 拆分分隔符（按优先级尝试）：编号 / 换行 / 分号 / 顿号。 */
const LIST_SEP = /(?:^\s*\d+[.)、）]\s*|\n+|；|;|、)/m
/** 是否含任何可拆分隔符（用于区分"拆不动"与"拆后全是编号壳"）。 */
const HAS_SEP = /\n+|；|;|、|\d+[.)、）]/

function isShellLike(s: string): boolean {
    // 纯编号壳（"1." / "1）" / "①"）或空串
    return s.trim() === '' || /^\s*(\d+[.)、）]|[①-⑳])\.?$/.test(s)
}

/**
 * 解析目标文本 → 子任务计划（标题去重去空；长单段不拆）。
 * @param maxChars 长单段阈值（字；缺省 120，模块设置 employeeModule.assign.goalSplitMaxChars 可配）
 */
export function planGoalTasks(goal: string, maxChars = 120): { tasks: GoalTaskItem[]; raw: string } {
    const raw = goal.trim()
    if (raw === '') return { tasks: [], raw }
    // 无任何分隔符 → 整段单任务；有分隔符但拆后全为空（纯编号壳）→ 不给任务
    if (!HAS_SEP.test(raw)) {
        const t = raw.length > maxChars ? raw.slice(0, maxChars) + '…' : raw
        return { tasks: [{ title: t, description: raw.length > maxChars ? raw : null }], raw }
    }
    // 尝试按列表分隔符拆（正则带 /m 只匹配行首编号；换行/分号/顿号全局）
    const parts = raw
        .split(LIST_SEP)
        .map((s) => s.trim())
        .filter((s) => s !== '' && !isShellLike(s))
    const tasks: GoalTaskItem[] = []
    const seen = new Set<string>()
    for (const p of parts) {
        const key = p.replace(/\s+/g, '')
        if (seen.has(key)) continue
        seen.add(key)
        tasks.push({ title: p.length > maxChars ? p.slice(0, maxChars) + '…' : p, description: p.length > maxChars ? p : null })
    }
    return { tasks, raw }
}

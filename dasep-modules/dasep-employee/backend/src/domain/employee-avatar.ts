/**
 * 员工头像分配 —— 纯函数，零 IO（可单测）。
 *
 * 为什么需要（2026-11-25）：技能/一句话建团队时，草案只给 name / role / persona，
 * 不带头像；落库 avatar 为 NULL，前端就只能按名字映射，名字又不在 9 个老模板里，
 * 于是**一批员工全是同一张默认蓝人形**（用户截图：六个员工一模一样）。
 *
 * 这里给「一批新建员工」批量分配目录 id（a01–a36），三条口径：
 *   1. **同批不重样**：36 个 id 对一批（通常 3–6 人）绰绰有余；
 *   2. **优先避开全库已用**：不与现有员工撞色；已用太多时退回「同批不重样」；
 *   3. **确定性**：同一批（同 seed）每次都分到同一组，重放/重试不会换来换去。
 *
 * ⚠️ id 是**落库契约**（前端 `AVATAR_CHOICES` 按 id 解析图标与配色），只能追加不能改名。
 * 本文件只存 id 列表，不含任何图标/React 依赖 —— 前后端各有一份目录时以 id 对齐。
 */

/** 头像目录 id（与前端 `marketing/employeeAvatars.tsx` 的 AVATAR_CHOICES 一一对应）。 */
export const EMPLOYEE_AVATAR_IDS: readonly string[] = Array.from(
    { length: 36 },
    (_, i) => `a${String(i + 1).padStart(2, '0')}`,
)

/** 稳定的 32 位字符串哈希（与前端 groupAvatar 同算法，便于前端预期一致）。 */
function hashOf(seed: string): number {
    let h = 0
    for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0
    return h
}

export interface AssignAvatarsOptions {
    /** 起点扰动：一般传 teamId / 团队名，让不同批次从目录不同位置开始取。 */
    seed?: string
    /** 全库已在用的 avatar id（null/空串会被忽略）。 */
    taken?: Iterable<string | null | undefined>
}

/**
 * 给 `count` 个新员工分配头像 id。
 *
 * @returns 长度恰为 count；极端情况（已用 id 覆盖了全部目录且 count 仍很大）才允许本批内重复。
 */
export function assignEmployeeAvatars(count: number, opts: AssignAvatarsOptions = {}): string[] {
    const n = Math.max(0, Math.floor(count))
    if (n === 0) return []
    const ids = EMPLOYEE_AVATAR_IDS
    const used = new Set<string>()
    for (const t of opts.taken ?? []) {
        if (typeof t === 'string' && t !== '') used.add(t)
    }
    const out: string[] = []
    let cursor = hashOf(opts.seed ?? '') % ids.length
    for (let i = 0; i < n; i += 1) {
        // 从 cursor 起扫一圈找「本批 + 全库」都没用过的；扫完一圈仍没有 → 允许与全库重复（但不与本批重复）。
        let picked: string | undefined
        for (let step = 0; step < ids.length; step += 1) {
            const candidate = ids[(cursor + step) % ids.length]!
            if (!used.has(candidate)) {
                picked = candidate
                break
            }
        }
        if (picked === undefined) {
            // 全库已用满目录：只保证同批不重样（跨批撞色是必然的，不阻断创建）。
            for (let step = 0; step < ids.length; step += 1) {
                const candidate = ids[(cursor + step) % ids.length]!
                if (!out.includes(candidate)) {
                    picked = candidate
                    break
                }
            }
        }
        picked = picked ?? ids[cursor % ids.length]!
        out.push(picked)
        used.add(picked)
        cursor = (ids.indexOf(picked) + 1) % ids.length
    }
    return out
}

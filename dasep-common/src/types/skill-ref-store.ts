/**
 * 进程内「**本轮**用户手动使用的技能」共享 store。
 *
 * ## 口径（用户 2026-11-14）
 *
 * 所有技能及技能的工具，用户本轮没有手动使用技能，一律不准进上下文。
 * 因此激活集是**本轮**语义，不是「会话级累积」：某一轮 `/docx` 激活过的技能，
 * 下一轮只发一句「你好」时必须自动清空，技能工具全部退出 wire。
 *
 * （旧实现是会话级累积、只在会话删除时才清，导致「用过一次技能 → 之后每一轮
 * 工具都常驻」；这正是用户口径下最典型的漏口。）
 *
 * ## 生命周期
 *
 *  - 每轮用户提交（`useChatSession.submit` → `sessionMeta/setSkillRef`）：
 *    后端先 `resetSessionSkillRefs(sid)` 清掉上一轮，再按**本轮文本**解析
 *    `/<skill-id>` / slash 短名 / 显式 skillId 登记。无引用 → 空集。
 *  - 同一轮内模型成功调用内核 `skill` 工具（`tools/post-execute`）：
 *    `addSessionSkillRef` 追加到本轮集合，供本轮后续 step 使用（不 reset）。
 *  - 下一轮提交再次 reset —— 历史消息里的 `/技能` 不会回灌。
 *
 * ## 消费方
 *
 *  - 工具面：`dasep-skill-pack-index#skillToolWhen` / 模块侧同名实现（`tools.resolve` 实时判定）；
 *    `dasep-auto-tool-profile` 的 assemble 裁剪 / light 档豁免 / pre-execute 兜底；
 *  - 提示面与工具面共用这一份镜像，不各自嗅探。
 *
 * ## 缺省值
 *
 * 未登记 = 空集（技能工具全部隐藏）。误判代价只是「少一批用不上的工具」，
 * 方向与安全边界一致（fail-closed）。
 */

/** sessionId → 本轮已激活技能 id 集合（每轮用户提交时由 setSkillRef 重置）。 */
const active = new Map<string, Set<string>>()

/** 清空某会话上一轮的登记（每轮提交前调用；空集即「本轮未手动使用技能」）。 */
export function resetSessionSkillRefs(sessionId: string): void {
    if (sessionId === '') return
    active.delete(sessionId)
}

/** 登记一次技能激活（幂等；skillId 非法值静默忽略）。 */
export function addSessionSkillRef(sessionId: string, skillId: string): void {
    if (sessionId === '' || skillId === '') return
    let set = active.get(sessionId)
    if (set === undefined) {
        set = new Set<string>()
        active.set(sessionId, set)
    }
    set.add(skillId)
}

/** 读某会话本轮已激活技能 id 列表（未登记 → 空数组）。顺序不保证稳定。 */
export function getSessionSkillRefs(sessionId: string | undefined): readonly string[] {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const set = active.get(sessionId)
    return set === undefined ? [] : [...set]
}

/** 会话被删除 / 归档时清掉登记。 */
export function forgetSessionSkillRefs(sessionId: string): void {
    active.delete(sessionId)
}

/**
 * 进程内「本会话已激活（引用）的技能」共享 store。
 *
 * ## 为什么需要它（2026-10-19 用户口径：「技能是关的，只有引用技能才出来」）
 *
 * 基础办公技能包的 42 个工具（officeRead 28 + officeWrite 14）注册在 DSH `ctx.tools`
 * 是**全局**的：完全控制档 pin 成 strong 后不再有任何东西隐藏它们 → 66 个工具全量进
 * wire，每请求固定烧 6.6k tok，且模型会去试一堆与当前任务无关的 office 工具。
 *
 * 预期语义与业务表四工具一致：**本会话激活了哪个技能，那个技能 `skill-pack.json`
 * `tools` 里的工具才上 wire**；`skill` 工具本身（interactive 组）常驻可见。
 *
 * ## 谁写它
 *
 * DSH 侧 `tools/post-execute`：模型调用内核 `skill` 工具**成功执行后**（= 已过审批、
 * 技能正文已注入）登记 `args.name`。放 post-execute 而不是 pre-execute，是因为
 * pre-execute 在审批**之前**——用户拒绝激活时不能留下登记。技能正文注入后模型的
 * 下一次请求会重新走 assemble，此时工具已在 wire 里。
 *
 * 判定消费方（与 formRef 同款分工，判定入口 `host/dasep-capability.ts`）：
 *  - 工具面：`dasep-auto-tool-profile` 在 `system-prompt/assemble` 按「已激活技能的
 *    allow_tools 并集」裁 wire tools；`tools/pre-execute` 对幻觉调用兜底拒绝。
 *
 * ## 缺省值
 *
 * 未登记 = 空集（技能工具全部隐藏）。误判代价是「模型少一批用不上的工具」，
 * 与 formRef 缺省方向一致；技能正文一旦激活即登记，不会误伤正常引用流。
 */

/** sessionId → 已激活技能 id 集合（会话级，不随回合清空：激活过的技能本会话持续可用）。 */
const active = new Map<string, Set<string>>()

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

/** 读某会话已激活技能 id 列表（未登记 → 空数组）。顺序不保证稳定。 */
export function getSessionSkillRefs(sessionId: string | undefined): readonly string[] {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const set = active.get(sessionId)
    return set === undefined ? [] : [...set]
}

/** 会话被删除 / 归档时清掉登记。 */
export function forgetSessionSkillRefs(sessionId: string): void {
    active.delete(sessionId)
}

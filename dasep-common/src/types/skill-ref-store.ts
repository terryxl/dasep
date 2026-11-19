/**
 * 进程内「**用户手动启用**的技能」共享 store（会话级粘性激活）。
 *
 * ## 口径
 *
 * 2026-11-14：所有技能及技能的工具，用户没有手动使用技能，一律不准进上下文。
 * 2026-11-18（用户选定 B 方案）：**手动启用一次** ≠ **每条消息重新启用一次**。
 * 用户显式 `/技能` 或点名启用后，激活在**本会话内粘住**，普通消息（「继续」「再录一遍」
 * 「生成吧」）不再把它清掉；只有显式关闭 / 会话删除 / 进程重启才退场。
 *
 * 为什么改：旧实现每轮提交无条件 reset，导致「录制到一半、下一轮没敲 `/`」时
 * `openapi_record_stop` 从 wire 里消失 —— 用户还在录，却「停不下来」；紧接着的
 * `openapi_build_spec` 也被准入拒绝。技能激活只决定**工具可见性**，每次真实调用
 * 仍要过宿主的逐次审批弹窗，所以粘性不等于放宽写权限。
 *
 * ## 生命周期
 *
 *  - 显式启用：`useChatSession.submit` → `sessionMeta/setSkillRef`，从本轮文本解析
 *    `/<skill-id>` / slash 短名 / 显式 skillId 后 **add**（不再 reset）。
 *  - 显式关闭：文本命中 {@link isSkillCancelText}（`/关闭技能` 等），或 `args.clear === true`
 *    → `resetSessionSkillRefs` 清空。
 *  - 同一轮内模型成功调用内核 `skill` 工具（`tools/post-execute`）：`addSessionSkillRef`
 *    追加（不 reset），下几轮继续有效。
 *  - 会话删除：`forgetSessionSkillRefs`。进程重启：内存即失 —— **故 2026-11-19 起改由宿主
 *    把激活集落进 `dasep_session_meta.extra.skillRefs`，启动时用
 *    `hydrateSkillRefs` 回填**（此前重启即空，导致「还在录制、下一轮只说继续」时
 *    `openapi_record_stop` 直接从 wire 消失）。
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

/** 显式关闭技能的文本命令与判定（无状态，定义在 `skill-cancel.ts`，宿主与 UI 共用）。 */
export * from './skill-cancel.ts'

import { isSkillCancelText } from './skill-cancel.ts'

/** sessionId → 已激活技能 id 集合（会话级粘性，显式关闭时由 setSkillRef 清空）。 */
const active = new Map<string, Set<string>>()

/** 清空某会话的登记（显式关闭技能 / 会话删除时调用）。 */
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

/**
 * 一轮「技能引用同步」的完整判定（粘性激活口径的唯一实现，宿主 handler 只负责调用它）。
 *
 *  - 文本命中 {@link isSkillCancelText} 或 `clear === true` → 清空，本轮不再登记；
 *  - 否则本轮显式 skillId / 文本里的 `/<skill-id>` → **追加**（已有的其它技能继续有效）；
 *  - 都没有 → 保持上一次的激活集（**这是与旧「每轮 reset」的唯一行为差异**）。
 */
export function applySkillRefTurn(
    sessionId: string,
    input: { skillId?: string; text?: string; clear?: boolean; resolveFromText?: (text: string) => string | undefined },
): { skillId: string | null; cancel: boolean; activated: readonly string[] } {
    const text = typeof input.text === 'string' ? input.text : ''
    const cancel = input.clear === true || isSkillCancelText(text)
    if (cancel) resetSessionSkillRefs(sessionId)
    let skillId = typeof input.skillId === 'string' ? input.skillId.trim() : ''
    if (skillId === '' && input.resolveFromText !== undefined && !cancel) {
        skillId = input.resolveFromText(text) ?? ''
    }
    if (!cancel && skillId !== '') addSessionSkillRef(sessionId, skillId)
    return { skillId: skillId || null, cancel, activated: getSessionSkillRefs(sessionId) }
}

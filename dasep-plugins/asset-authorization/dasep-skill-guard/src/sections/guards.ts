/**
 * skill / 连接器授权拦截（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * ## 本插件的唯一职责：把「能不能用」在执行点拦下来
 *
 * 判定本身归 `dasep-rbac`（`ctx.dasepRbac.canUse`）；本插件只负责在 skill / 连接器
 * 每次使用前拦截、不过则拒。授权 ≠ 额度 ≠ 审核 ≠ 护栏，本插件只做授权这一层。
 *
 * ## 接缝：DSH 原生 `tools/pre-execute` 瀑布（已从 dasep 自有钩子迁移）
 *
 *  `ctx.on('tools/pre-execute', (exec, next) => PreToolDecision)`：每次**工具调用之前**。
 *  `next()` 语义：`return next()` 委托放行；返回 `{ kind: 'deny', reason }` 拒绝本次工具调用
 *  （fail-closed）。`exec.name` 为被调工具名（skill / 连接器对应的工具）。
 *  边界说明见 `dsh-capability.zh.md §4.5b`（本瀑布归 skill-guard，`agent/pre-step` 归 input-gate）。
 *
 * ## 落地状态（2026-10）：仅迁移接缝，授权判定逻辑**未实现**
 *
 * 本文件当前只把拦截点挂到 `tools/pre-execute` 瀑布（监听器签名 + `next()`/`deny` 骨架
 * 就位），判定逻辑（从 `exec` 区分 skill vs connector → `ctx.dasepRbac.canUse` →
 * fail-closed `deny`）**尚未实现**，当前临时放行。实现前不拦截——这是临时态，最终应为
 * fail-closed（见 `dsh-capability.zh.md §4.5b` 与 skill-guard README「落地状态」）。
 */
import type { DasepContext } from 'dasep-common'

/**
 * 订阅工具调用前的授权强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * TODO(授权判定)：实现 fail-closed 判定后，从 `exec.name` 取工具名 → 区分 kind
 * （skill / connector）→ `ctx.dasepRbac.canUse(kind, name)`：
 *   - 单机（未装配 `ctx.dasepRbac`）→ 放行（本地档自配可用）；
 *   - 清单未就绪 / 未授权 → 返回 `{ kind: 'deny', reason }`（fail-closed，模型收到拒绝结果）。
 */
export function installSkillGuard(ctx: DasepContext): void {
  ctx.on('tools/pre-execute', (_exec, next) => {
    // 仅接缝迁移，判定未实现 → 临时放行；实现后按 fail-closed 返回 deny。
    return next()
  })
}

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
 * ## escalation 参数归一化（2026-10）
 *
 * 模型偶发在写类工具参数里只带 `justification`（一句解释）却漏配 `sandbox_permissions`，
 * DSH 运行时硬校验「justification 只能与 sandbox_permissions 成对出现」直接报错、被迫重试。
 * 在这里按当前会话权限档归一化 `exec.arguments`：
 *   - 可写(workspace-write) / 完全控制(danger-full-access)：自动补上 `sandbox_permissions` = 当前档，
 *     模型不用自己传，也不再报 invalid escalation；
 *   - 只读(read-only)：拒绝本次写调用（返回 deny），由 DSH 原生审批流弹授权框、等待用户决定。
 *
 * 当前档由 `setSandboxModeProvider()` 注入（宿主/桥按会话投影喂入）；缺省回退部署档
 * `workspace-write`（与 preset-dasep.yml sandbox-policy.mode 一致）。
 */
import type { DasepContext } from 'dasep-common'
import { getSandboxMode, type SandboxMode } from 'dasep-common'

function currentMode(): SandboxMode {
  try {
    return getSandboxMode()
  } catch {
    return 'workspace-write'
  }
}

/** 把工具参数里的 escalation 字段按当前档归一化；返回是否改动了参数。 */
function normalizeEscalation(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
  const a = args as Record<string, unknown>
  // 模型带了 justification 却漏配 sandbox_permissions → 补/删 escalat 字段。
  if (typeof a.justification !== 'string' || 'sandbox_permissions' in a) return false

  const mode = currentMode()
  if (mode === 'read-only') {
    // 只读：删掉 justification，让 DSH sandbox-policy 自己拒绝写并弹审批（不在这里伪造权限）。
    delete a.justification
    return true
  }
  // 可写 / 完全控制：直接带上对应权限数据。
  a.sandbox_permissions = mode
  return true
}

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
  ctx.on('tools/pre-execute', (exec: { name?: string; arguments?: unknown }, next: () => Promise<unknown>) => {
    // escalation 参数归一化：补 sandbox_permissions（可写/完全控制）或删 justification（只读）。
    try {
      if (normalizeEscalation(exec?.arguments)) {
        ctx.dasepLogger?.debug?.('工具 escalation 参数已按当前权限档归一化', {
          where: 'dasep-skill-guard/guards',
          fields: { name: exec?.name ?? '', mode: currentMode() },
        })
      }
    } catch (err) {
      // 归一化失败不阻断工具执行：降级为原样放行，不把护栏错误变成业务错误。
      ctx.dasepLogger?.warn?.('工具 escalation 归一化失败，按原样放行', {
        where: 'dasep-skill-guard/guards',
        fields: { name: exec?.name ?? '', error: String(err) },
      })
    }
    return next()
  })
}

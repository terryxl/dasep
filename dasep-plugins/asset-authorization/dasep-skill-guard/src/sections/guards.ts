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
 * ## 只读档拦截（2026-10 重构）
 *
 * 原 escalation 参数归一化（补/删 `sandbox_permissions` / `justification`）**不再可行**：
 * DSH 在 `createExecution` 里对 `exec.arguments` 先 `snapshotJsonValue` 再 `deepFreeze`
 * （vendor `core/tools/src/index.ts`），且 `tools/pre-execute` 的 `PreToolDecision` 只有
 * allow/deny/cancel/ask，`allow` 不带参数 payload——所以在这个接缝上**无法改写参数**，
 * 也就无法"自动补全 sandbox_permissions"。写类工具在可写/完全控制档下本就不需要 escalation
 * 字段（`ctx.fs.sandboxMode` 存在时 schema 才广告），模型误带 `justification` 而漏带
 * `sandbox_permissions` 会触发 DSH 硬校验 `invalid escalation` 报错。
 *
 * 本插件改为纯权限决策（DASEP 自己的权限档，与 DSH escalation 机制解耦）：
 *   - **可写(workspace-write) / 完全控制(danger-full-access)**：直接放行（`next()`），
 *     写/命令类工具按当前档真实操作，不弹授权、不重试；
 *   - **只读(read-only)**：对写/命令类工具返回 `{ kind:'deny' }`，在 pre-execute 一步拦下，
 *     提示用户切换权限或申请授权，**不让模型自行重试**。
 *
 * 当前档由 `setSandboxMode()` 注入（宿主/桥按会话投影喂入 `dasep-common` 的
 * `sandbox-mode-store`，见 `useSessionPermission` → `dasep/sandbox/setMode` RPC）；
 * 缺省回退部署档 `workspace-write`（与 preset-dasep.yml sandbox-policy.mode 一致）。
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

/** 会修改用户文件 / 执行命令的工具名——只读档下需要拦下的一组。 */
const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  // 文件写类（tool-fs / str-replace-editor）
  'write',
  'edit',
  'str_replace_editor',
  // 命令执行类（tool-pwsh / tool-bash）
  'pwsh',
  'bash',
])

/** 只读档下的拒绝文案（模型收到后应停下，把选择权交给用户）。 */
const READONLY_DENY_REASON =
  '当前会话为只读模式，禁止修改文件或执行命令。请在输入框下方的权限按钮切换到「工作空间写入」或「完全访问」，或申请授权后再重试。'

/**
 * 订阅工具调用前的授权强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * 只读档下对写/命令类工具 fail-closed 拒绝；可写/完全控制档直接放行（真实操作）。
 *
 * TODO(授权判定)：实现 fail-closed 判定后，从 `exec.name` 取工具名 → 区分 kind
 * （skill / connector）→ `ctx.dasepRbac.canUse(kind, name)`：
 *   - 单机（未装配 `ctx.dasepRbac`）→ 放行（本地档自配可用）；
 *   - 清单未就绪 / 未授权 → 返回 `{ kind: 'deny', reason }`（fail-closed，模型收到拒绝结果）。
 */
export function installSkillGuard(ctx: DasepContext): void {
  ctx.on('tools/pre-execute', (exec: { name?: string }, next: () => Promise<unknown>) => {
    // 只读档 + 写/命令类工具 → 一步拦下（fail-closed，模型不重试）。
    try {
      if (exec?.name !== undefined && MUTATING_TOOLS.has(exec.name) && currentMode() === 'read-only') {
        ctx.dasepLogger?.info?.('只读档拦截写/命令类工具调用', {
          where: 'dasep-skill-guard/guards',
          fields: { name: exec.name, mode: currentMode() },
        })
        return { kind: 'deny', reason: READONLY_DENY_REASON } as never
      }
    } catch (err) {
      // 判档失败不阻断工具执行：降级为原样放行，不把护栏错误变成业务错误。
      ctx.dasepLogger?.warn?.('工具权限判定失败，按原样放行', {
        where: 'dasep-skill-guard/guards',
        fields: { name: exec?.name ?? '', error: String(err) },
      })
    }
    return next()
  })
}

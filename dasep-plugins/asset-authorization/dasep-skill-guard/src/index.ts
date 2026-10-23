/**
 * dasep-skill-guard —— skill / 连接器使用的授权强制点（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`SkillGuardConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。接缝订阅在 `sections/`：
 * - `sections/guards.ts`：`tools/pre-execute` 权限拦截（v1 已落地）。
 * - `sections/loop-breaker.ts`：`tools/pre-execute` 循环护栏（健壮性兜底，独立于权限）。
 * - `sections/turn-grants.ts`：回合级授权记忆边界维护（`agent/pre-step`）。
 * - `sections/tool-hiding.ts`：按档位从模型可见清单摘除工具（挂 `agent/created` 等）。
 */
import { type DasepContext, onStart, onStop } from '@dasep-ai/common'
import { installSkillGuard } from './sections/guards.ts'
import { installLoopBreaker } from './sections/loop-breaker.ts'
import type { SkillGuardConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-skill-guard'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { SkillGuardConfig } from './sections/config.ts'

// ── sections 统一导出 ────────────────────────────────────────────────
// 插件内部的所有导出统一经 index.ts；外部消费方一律
//   `import { x } from '@dasep-plugins/skill-guard'`（包名，node_modules 软链解析到插件 dist 产物），
// 禁止 `src/sections/*` 路径 import（路径引会绕过唯一出口约定，破坏打包入口与类型面）。
export { applyApprovalGate, toApprovalSubject, installSkillGuard } from './sections/guards.ts'
export type { ApprovalGateDeps, ApprovalGateSnapshot } from './sections/guards.ts'
export { noteLoopTurn, clearLoopState, checkLoop, installLoopBreaker } from './sections/loop-breaker.ts'
export type { LoopCheck } from './sections/loop-breaker.ts'
export { installToolHiding } from './sections/tool-hiding.ts'
export { installTurnGrants } from './sections/turn-grants.ts'

/**
 * 装配入口：只做 name / config / apply 骨架（§3.1.1），业务逻辑全部在 `sections/`。
 */
export function apply(ctx: DasepContext, config: SkillGuardConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 订阅强制点；返回的注销函数即取消订阅，卸载自动清理（C-6 / R1）。
    installSkillGuard(ctx)
    // 循环护栏：维护回合边界与清理，复用与 guards 同进程的 states 单例。
    installLoopBreaker(ctx)
  })

  onStop(ctx, () => {
    // ctx.on 的 effect 已随 scope 清理；无残留副作用
  })
}

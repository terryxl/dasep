/**
 * dasep-skill-guard —— skill / 连接器使用的授权强制点（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`SkillGuardConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。接缝订阅（DSH `tools/pre-execute` 瀑布）在
 * `sections/guards.ts`（`installSkillGuard`），授权判定逻辑待实现。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installSkillGuard } from './sections/guards.ts'
import type { SkillGuardConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-skill-guard'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { SkillGuardConfig } from './sections/config.ts'

/**
 * 装配入口：只做 name / config / apply 骨架（§3.1.1），业务逻辑全部在 `sections/`。
 * - `sections/config.ts`：SkillGuardConfig 契约。
 * - `sections/guards.ts`：授权拦截接缝（`tools/pre-execute` 瀑布订阅；判定逻辑待实现）。
 */
export function apply(ctx: DasepContext, config: SkillGuardConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 订阅两个强制点；返回的注销函数即取消订阅，卸载自动清理（C-6 / R1）。
    installSkillGuard(ctx)
  })

  onStop(ctx, () => {
    // ctx.on 的 effect 已随 scope 清理；无残留副作用
  })
}

/**
 * dasep-rbac —— 授权判定（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`RbacConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。判定服务的装配 / 卸载逻辑全部在
 * `sections/service.ts`（`installRbac` / `uninstallRbac`）；授权清单拉取编排与判定服务
 * 构建在 `service/authorization.ts`。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installRbac, uninstallRbac } from './sections/service.ts'
import type { RbacConfig } from './sections/config.ts'

/** 重新导出授权清单拉取入口（桌面版登录 / 打开系统时直接调用，公共 API 保持不变）。 */
export { refreshAuthorizations } from './service/authorization.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-rbac'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { RbacConfig } from './sections/config.ts'

/**
 * 装配入口：只做 name / config / apply 骨架（§3.1.1），业务逻辑全部在 `sections/`。
 * - `sections/config.ts`：RbacConfig 契约。
 * - `sections/service.ts`：授权判定服务（`ctx.dasepRbac`）的装配 / 卸载。
 * - `service/authorization.ts`：授权清单拉取编排（`refreshAuthorizations`）与判定服务构建（`buildRbacService`）。
 */
export function apply(ctx: DasepContext, config: RbacConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    installRbac(ctx)
  })

  onStop(ctx, () => {
    uninstallRbac(ctx)
  })
}

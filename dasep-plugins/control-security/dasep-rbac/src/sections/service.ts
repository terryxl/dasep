/**
 * 授权判定服务装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 把 {@link buildRbacService} 构建出的判定服务挂到 `ctx.dasepRbac`（skill-guard 等消费）；
 * 卸载时清空，不残留副作用。授权清单拉取本身由桌面版在登录 / 打开系统时调
 * `refreshAuthorizations`（见 CHECKLIST），装配路径上不做任何 IO。
 */
import type { DasepContext } from '@dasep-ai/common'
import { buildRbacService } from '../service/authorization.ts'

/**
 * 装配授权判定服务到 `ctx.dasepRbac`（skill-guard 等消费）。
 *
 * 已装配则不重复覆盖；判定只读内存，拉取由桌面版登录后调 `refreshAuthorizations`。
 */
export function installRbac(ctx: DasepContext): void {
  // 装配授权判定服务到 ctx.dasepRbac（skill-guard 等消费）。
  // 拉取本身由桌面版在登录 / 打开系统时调 refreshAuthorizations（见 CHECKLIST）。
  if (!ctx.dasepRbac) ctx.dasepRbac = buildRbacService(ctx)
}

/** 卸载 `ctx.dasepRbac`，不得残留副作用（C-6 / R1）。 */
export function uninstallRbac(ctx: DasepContext): void {
  // 卸载时清理，不得残留副作用（C-6 / R1）
  ctx.dasepRbac = undefined
}

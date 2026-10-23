/**
 * dasep-model-router 业务：内存凭据桥装配（§3.1.1：业务逻辑与装配入口分离）。
 *
 * 核心能力：把内存优先的 `ctx.dasepCredentials` 挂进 DSH（见 README「内存凭据桥」）。
 * 先装配一次；云端连通（`dasep/saas-online`，remote-client 上线广播）后补跑一次，
 * 消除插件加载顺序依赖——`ctx.dasepCredentials`（DSH 官方 `credentials` 经 service-bridge
 * 桥接）在 DSH 挂载后才存在。
 *
 * **注意**：桥输出挂的是 DSH **官方注册名 `credentials`**（DSH 的 llm / connection / webhook
 * 官方代码消费 `ctx.credentials`，vendor 契约不可改名）；我们自己的消费统一走
 * `ctx.dasepCredentials`。deepseek-harness 源码一律不动。
 */
import { DASE_EVENTS, type DasepContext } from '@dasep-ai/common'
import { installModelCredentials, type InstallModelCredentialsResult } from './install.ts'
import type { ModelRouterConfig } from './config.ts'

/**
 * 装配内存凭据桥；只在接缝齐备时生效，缺接缝则降级（R4）。
 * 返回 disposer：卸载时摘除桥引用。
 */
export function installModelBridge(
  ctx: DasepContext,
  config: ModelRouterConfig = {},
): () => void {
  let bridge: InstallModelCredentialsResult | undefined

  /** 装配内存凭据桥；只在接缝齐备时生效，缺接缝则降级（R4）。 */
  const install = () => {
    if (bridge) return
    bridge = installModelCredentials(ctx, {})
  }

  // 核心能力之一：把内存优先的 ctx.dasepCredentials 挂进 DSH（见 README「内存凭据桥」）。
  install()

  // 云端连通后补跑一次（remote-client 上线广播；早于它的插件此时再装配，
  // 消除插件加载顺序依赖——ctx.dasepCredentials 在 DSH 挂载后才存在）。
  ctx.on(DASE_EVENTS.SAAS_ONLINE, () => {
    install()
  })

  return () => {
    bridge?.dispose()
    bridge = undefined
  }
}

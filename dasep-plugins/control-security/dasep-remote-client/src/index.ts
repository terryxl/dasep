/**
 * dasep-remote-client —— 远端管控面客户端（装配入口）。
 *
 * 按插件源码组织规范（plugin.zh.md §3.1.1）：根目录只保留 index.ts，具体实现归入
 * `sections/`、`sdk/` 与 `websocket/`。本文件只按顺序保留四段：**import → export（公共 API
 * 重新导出）→ name → config → apply**，不写任何业务实现。
 * - `sections/config.ts`：RemoteClientConfig 契约。
 * - `sections/sdks.ts`：四个云端 SDK + WebSocket 客户端的装配 / 卸载逻辑（installSdks / uninstallSdks）。
 * - `sdk/*.ts`：登录、模型配置、遥测、授权、权限五个云端 SDK 实现 + saas 配置读取。
 * - `websocket/`：WebSocket 连接信息 SDK（加密取端点）+ `installWsClient`（建实例 / 挂
 *   `ctx.dasepWs` / 下行消息解析广播到 `dasep/ws/message`）+ `parseInbound`（envelope 解析）。
 */
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import type { RemoteClientConfig } from './sections/config.ts'
import { installSdks, uninstallSdks } from './sections/sdks.ts'

// —— export：公共 API 重新导出（host/login.ts 等外部消费方保持兼容）——
export * from './sdk/login-sdk.ts'
export {
  installModelSdk,
  installTelemetrySdk,
  installAuthorizationSdk,
  installPermissionSdk,
} from './sections/sdks.ts'
export { installWsClient, uninstallWsClient, parseInbound } from './websocket/install-ws-client.ts'
export { WsEndpointSdk, type WsEndpointSdkOptions } from './websocket/ws-endpoint-sdk.ts'

// —— name：插件 id，与 cordis.yml 的 id 保持一致 ——
export const name = 'dasep-remote-client'

// —— config：插件配置契约（来自 sections/config.ts）——
export type { RemoteClientConfig } from './sections/config.ts'

// —— apply：装配入口，只做骨架（§3.1.1），业务逻辑全部在 sections/ ——
export function apply(ctx: DasepContext, config: RemoteClientConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 云端连通后装配模型配置 / 遥测 / 授权 / 权限四个 SDK；
    // 桌面版在重启 / 登录处主动拉取配置与授权清单（host/login.ts 调 installXxxSdk）。
    installSdks(ctx)
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
    uninstallSdks(ctx)
  })
}

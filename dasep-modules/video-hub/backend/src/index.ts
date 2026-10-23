/**
 * video-hub 后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-automation-store。
 *
 * 职责：① 注册三个 slash 命令（/视频下载 /视频信息 /视频摘要）到 ctx.dasepCommands
 * （平台 dasep-module-backend 已把 ctx.dasepCommands 透传给模块）；② 挂模块 RPC channel
 * `dasep-video-hub`，前端主页/详情页经 createDshRpc().call('dasep-video-hub/video/…') 调 python
 * sidecar。命令 execute 与 RPC handler 都经 sidecar.ts 按需 spawn python（helper 采集链）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import { registerModuleChannel, type ModuleRpcContext } from '@dasep-ai/core'
import { videoChannelMethods, VIDEO_CHANNEL } from './video-rpc.js'
import { videoCommands } from './video-commands.js'

export const name = 'dasep-video-hub-store'
export const inject = ['webServer', 'connection']

const log = () => getDefaultLogger('dasep-video-hub')

export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
  const disposers: Array<() => void> = []

  // ① 注册 slash 命令。命令服务由平台透传（ctx.dasepCommands）；缺省则跳过，不阻断 RPC/前端。
  const commands = videoCommands()
  if (ctx.dasepCommands) {
    for (const desc of commands) disposers.push(ctx.dasepCommands.register(desc))
    log().info(`video-hub 已注册 ${commands.length} 条命令（/视频下载 /视频信息 /视频摘要）`)
  } else {
    log().warn('未装配 ctx.dasepCommands，跳过 video-hub 命令注册（RPC/前端不受影响）')
  }

  // ② 挂模块 RPC channel：前端经 call('dasep-video-hub/video/extract|meta', {url}) 调 python。
  const routeDispose = registerModuleChannel(ctx, VIDEO_CHANNEL, videoChannelMethods())
  disposers.push(routeDispose)
  log().info(`video-hub 后端已装配（RPC channel=${VIDEO_CHANNEL}）`)

  return async () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    log().info('video-hub 后端已卸载')
  }
}

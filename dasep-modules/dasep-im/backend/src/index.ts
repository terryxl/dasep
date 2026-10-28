/**
 * IM 通道后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-employee 模块。
 *
 * 职责（G0→G2 已落地；S25 接入数字员工桥接）：
 *   - 打开模块 RPC channel `dasep-im`（走 dasepRPC，前端经 `createDshRpc().call('dasep-im/im/…')`）；
 *   - 持有二维码会话内存表；挂接微信（iLink）/ QQ（官方 Bot v2）适配器；
 *   - 把桥接传输面挂到共享 backendCtx（ctx.dasepImApi，供数字员工桥接回发）；
 *   - S25 桥接装配：检测 ctx.dasepEmployeeApi + ctx.dasepImBridgeStore 齐备后创建
 *     数字员工桥接实例（createImBridge，dasep-core）并注册 inbound（setInboundHandler）。
 *     由于模块按清单串行装配，本模块可能先于 dasep-employee apply——此时启动短轮询
 *     （500ms × 最多 60 次）等 employee 模块挂出两件套后完成装配，清单顺序无关。
 */
import { getDefaultLogger, DASEP_IM_CHANNEL, type ImBridgeTransportApi } from '@dasep-ai/common'
import { registerModuleChannel, createImBridge, type ModuleRpcContext, type ImBridge } from '@dasep-ai/core'
import { imChannelMethods, imTransportApi, setInboundHandler } from './im-rpc.js'

export const name = 'dasep-im-backend'

/** 注入 DSH 服务：webServer（挂路由）。 */
export const inject = ['webServer', 'connection']

/** 日志定位。 */
const WHERE = { file: 'dasep-modules/dasep-im/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-im-backend')

/** employee 模块挂出的桥接依赖两件套（装配器传同一普通对象 ctx）。 */
interface EmployeeBridgeDeps {
  dasepEmployeeApi?: unknown
  dasepImBridgeStore?: unknown
}

/**
 * 尝试装配数字员工桥接（幂等）：employee 侧两件套齐备且未装配 → 创建桥接实例、
 * 挂 ctx.dasepImBridge、注册 inbound；已装配则跳过。
 * @returns true = 本次完成装配；false = 依赖未齐/已装配。
 */
function tryInstallBridge(ctx: ModuleRpcContext, transport: ImBridgeTransportApi): boolean {
  const shared = ctx as unknown as EmployeeBridgeDeps & { dasepImApi?: ImBridgeTransportApi; dasepImBridge?: ImBridge }
  if (shared.dasepImBridge !== undefined) return true
  if (shared.dasepEmployeeApi === undefined || shared.dasepImBridgeStore === undefined) return false
  // 员工 api 能力面与桥接 DAO 都是 @dasep-ai/common 契约；运行时按契约取用。
  const employee = shared.dasepEmployeeApi as Parameters<typeof createImBridge>[0]['employee']
  const store = shared.dasepImBridgeStore as Parameters<typeof createImBridge>[0]['store']
  const bridge = createImBridge({ store, transport, employee })
  shared.dasepImBridge = bridge
  setInboundHandler((channel, payload) => {
    void bridge.handleInbound(channel, payload)
  })
  log().info('数字员工桥接已装配并注册 inbound（微信/QQ 消息路由至员工/团队）', {
    where: `${WHERE.file}#tryInstallBridge`,
  })
  return true
}

/**
 * 装配：挂载 RPC channel `dasep-im` + 桥接传输面 + 数字员工桥接。
 * @returns 卸载函数（卸路由 + 清等待轮询）。生命周期由装配器（dasep-module-backend host 插件）收集。
 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
  const shared = ctx as unknown as EmployeeBridgeDeps
  const routeDispose = registerModuleChannel(
    ctx,
    DASEP_IM_CHANNEL,
    // 绑定 DAO 惰性取用：employee 模块可能晚于本模块 apply（装配顺序无关）。
    imChannelMethods({
      getBindingStore: () => shared.dasepImBridgeStore as import('./im-rpc.js').ImBindingStoreLike | undefined,
    }),
  )
  const transport = imTransportApi()
  ;(ctx as unknown as { dasepImApi?: ImBridgeTransportApi }).dasepImApi = transport
  // 桥接装配：im 在 employee 之后 apply → 立即完成；im 在前 → 短轮询等 employee。
  if (!tryInstallBridge(ctx, transport)) {
    const waitTimer = setInterval(() => {
      if (tryInstallBridge(ctx, transport)) clearInterval(waitTimer)
    }, 500)
    setTimeout(() => clearInterval(waitTimer), 30_000)
  }
  log().debug(`IM 通道后台就绪：RPC channel=${DASEP_IM_CHANNEL}`, {
    where: `${WHERE.file}#apply()`,
    channel: DASEP_IM_CHANNEL,
  })
  return async () => {
    routeDispose()
  }
}

/**
 * 审批中枢装配 —— `createApprovalCenter`（dasep-core / approval）。
 *
 * 把「审批单存储 + 工具声明注册表 + 统一拦截闸门 + 审批通道 + 超时扫描」组装成一个
 * 自洽的审批中枢，并挂到 webserver 的 `/api/<channel>/*`（沿用 registerModuleChannel）。
 *
 * ## 用途
 *
 * dasep-business 的业务审批、以及任何三方注入模块，都复用这一个中枢：
 * - 模块在 apply 时 `center.registry.register({ toolId, policy, catalog, permissions })` 声明要监管的工具；
 * - 模型要调某工具时走 `center.gate.invoke(call)`（权限门 + 审批门 + 建单挂起）；
 * - 用户裁决走 channel `ticket/respond`（同意 → effect-runner 自动执行）；
 * - 撤回 / 超时走 `ticket/revoke` / `ticket/expire`（「射频消失通道」）。
 *
 * ## 生命周期（与 registerModuleChannel 同款）
 *
 * `dispose` 只卸载路由 + 停超时扫描，**不关 db**（db 由装配方持有 / 关闭，避免抢连接）。
 */
import { createApprovalTaskStore, ensureApprovalTaskSchema, type IAppDb } from '@dasep-ai/storage'
import { getDefaultLogger, type ApprovalEffectExecutor, type ILogger, type IApprovalTaskStore } from '@dasep-ai/common'
import { registerModuleChannel, type ModuleRpcContext } from '../rpc/module-channel.ts'
import { createApprovalToolRegistry, type ApprovalToolRegistryImpl } from './tool-registry.ts'
import { createApprovalGate, type ApprovalGate } from './gate.ts'
import { createApprovalChannelMethods, type ApprovalChannelMethods } from './channel.ts'
import { createApprovalExpireScanner, type ApprovalExpireScanner } from './lifecycle.ts'

/** 审批中枢装配选项。 */
export interface ApprovalCenterOptions {
  /** 已打开的 IAppDb（审批单表建在此库；不关闭，由装配方持有）。 */
  db: IAppDb
  /** 收到「同意」后的执行器（本地改数据 / 云端调接口；宿主注入）。 */
  execute: ApprovalEffectExecutor
  /** DSH 上下文（webServer 挂路由 + connection 鉴权）。 */
  ctx: ModuleRpcContext
  /** channel 名（前端 call('<channel>/ticket/respond')）；缺省 `dasep.approval`。 */
  channel?: string
  /** 外部注册表（缺省新建一个空表；业务模块可把自己的注册表传入共享）。 */
  registry?: ApprovalToolRegistryImpl
  /** 日志器（缺省进程级默认）。 */
  logger?: ILogger
  /** 超时扫描间隔（ms）；0 则不自动启动。 */
  expireIntervalMs?: number
}

/** 装配完成的审批中枢。 */
export interface ApprovalCenter {
  /** 工具声明注册表（模块在此注册要监管的工具）。 */
  readonly registry: ApprovalToolRegistryImpl
  /** 统一拦截闸门（gate.invoke(call) → allow / block / approve-required）。 */
  readonly gate: ApprovalGate
  /** 审批单存储（dasep_approval_task 表 DAO）。 */
  readonly store: IApprovalTaskStore
  /** 审批通道方法表（挂到 channel）。 */
  readonly methods: ApprovalChannelMethods
  /** 超时扫描器（start / stop）。 */
  readonly scanner: ApprovalExpireScanner
  /** 释放：卸路由 + 停扫描（不关 db）。 */
  dispose(): void
}

export function createApprovalCenter(opts: ApprovalCenterOptions): ApprovalCenter {
  const channel = opts.channel ?? 'dasep.approval'
  const logger = opts.logger ?? getDefaultLogger('dasep-approval')
  const log = (m: string, f?: Record<string, unknown>) => logger.debug(m, f)

  // 建表 + 存储
  ensureApprovalTaskSchema(opts.db)
  const store = createApprovalTaskStore(opts.db)

  // 注册表 + 闸门 + 通道 + 扫描
  const registry = opts.registry ?? createApprovalToolRegistry()
  const gate = createApprovalGate({ registry, store })
  const methods = createApprovalChannelMethods({ store, registry, execute: opts.execute, scope: 'dasep-approval' })
  const scanner = createApprovalExpireScanner(store, {
    intervalMs: opts.expireIntervalMs ?? 60_000,
    log,
  })

  // 挂 channel 路由
  const routeDispose = registerModuleChannel(opts.ctx, channel, methods)

  if (opts.expireIntervalMs !== 0) scanner.start()

  log(`审批中枢就绪：channel=${channel} 工具注册=${registry.size()}`, { channel, tools: registry.size() })

  return {
    registry,
    gate,
    store,
    methods,
    scanner,
    dispose() {
      routeDispose()
      scanner.dispose()
    },
  }
}

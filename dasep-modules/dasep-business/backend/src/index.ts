/**
 * 企业业务后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-automation / dasep-knowledge。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，与本地向量库**同文件**），幂等建
 * `dasep_business_*` 表（骨架阶段先挂 RPC channel；表结构与 mock 播种随全域数映目录迁移完善），
 * 并挂载模块 RPC channel `dasep-business`（走 dasepRPC，前端经
 * `createDshRpc().call('dasep-business/business/…')`）。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createAppDbAt } from 'dasep-storage'
import { getDefaultLogger, getDbRoot } from 'dasep-common'
import { getApprovalCenter, registerModuleChannel, type ModuleRpcContext } from 'dasep-core'
import { BUSINESS_CHANNEL, businessChannelMethods } from './business-rpc.js'
import { registerBusinessTools } from './approval/index.ts'

export const name = 'dasep-business-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）。 */
export const inject = ['webServer', 'connection']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-business-store')

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/**
 * 装配：打开库 → 挂载 RPC channel（业务表 / mock 播种随目录迁移补充）。
 * @returns 卸载函数（卸路由 + 关连接）。生命周期由装配器（dasep-module-backend host 插件）收集。
 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
  const dbPath = resolveDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = createAppDbAt(dbPath)
  await db.open()
  // 挂模块 RPC channel：envelope method = `<channel>/<namespace>/<method>`，方法表在 business-rpc.ts
  const routeDispose = registerModuleChannel(ctx, BUSINESS_CHANNEL, businessChannelMethods())
  // 注册业务写类工具声明进统一审批中枢（dasep-approval-store 应先装配并 setApprovalCenter）：
  // 中枢未就绪（null）则记 warn 跳过 —— 注册幂等可重放，中枢就绪后装配方再调一次
  // registerBusinessTools(getApprovalCenter()) 即可；判定真源在 src/approval/business-catalog.ts。
  registerBusinessTools(getApprovalCenter())
  log().debug(`企业业务就绪：${dbPath}；RPC channel=${BUSINESS_CHANNEL}`, {
    where: `${WHERE.file}#apply()`,
    dbPath,
    channel: BUSINESS_CHANNEL,
  })
  return async () => {
    routeDispose()
    await db.close()
  }
}

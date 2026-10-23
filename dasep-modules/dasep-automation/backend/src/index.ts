/**
 * 自动化后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-approval-store + dasep-tools。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，与本地向量库**同文件**，
 * `dasep-common` 的 `getDbRoot()` 随「全局数据根目录」设置移动），幂等建
 * `dasep_automation` 表，创建并持有 `AutomationStore` 单例，并挂载模块 RPC channel
 * `dasep-automation`（走 dasepRPC，前端经 `createDshRpc().call('dasep-automation/automation/…')`）。
 *
 * 与向量存储的关系：各自 open 同一个库文件（SQLite WAL 支持多连接），只建
 * `dasep_` 前缀表（`dasep_automation`），不碰向量侧的 `vectors` / `chunks` 等表。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createAppDbAt } from '@dasep-ai/storage'
import { getDefaultLogger, getDbRoot } from '@dasep-ai/common'
import { registerModuleChannel, type ModuleRpcContext } from '@dasep-ai/core'
import { ensureAutomationSchema } from './automation-schema.js'
import { createAutomationStore, type AutomationStore } from './automation-store.js'
import { AUTOMATION_CHANNEL, automationChannelMethods } from './automation-rpc.js'

export const name = 'dasep-automation-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）。 */
export const inject = ['webServer', 'connection']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-automation/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-automation-store')

/**
 * 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。
 * 随「全局数据根目录」设置移动（`getDbRoot()` = `dirOf('db')`）。
 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

/** 模块级 DAO 单例（连接由 IAppDb 维持；未初始化返回 null）。 */
let automationStore: AutomationStore | null = null

/** 取自动化 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getAutomationStore(): AutomationStore | null {
    return automationStore
}

/** 装配：打开库 → 幂等建表 → 创建 DAO 单例 → 挂载 RPC channel。
 * @returns 卸载函数（卸路由 + 关连接 + 置空单例）。**生命周期由装配器（dasep-module-backend
 *  host 插件）收集**，不在 apply 内自行接入 cordis effect（apply 是 async，await 后
 *  activeScope 不可靠）。 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()
    const created = await ensureAutomationSchema(db)
    automationStore = createAutomationStore(db)
    // 挂模块 RPC channel：envelope method = `<channel>/<namespace>/<method>`，方法表在 automation-rpc.ts
    const routeDispose = registerModuleChannel(ctx, AUTOMATION_CHANNEL, automationChannelMethods(automationStore))
    log().debug(`自动化库就绪：${dbPath}（${created ? '已建表' : '表已存在，跳过'}）；RPC channel=${AUTOMATION_CHANNEL}`, {
        where: `${WHERE.file}#apply()`,
        dbPath,
        created,
        channel: AUTOMATION_CHANNEL,
    })
    return async () => {
        automationStore = null
        routeDispose()
        await db.close()
    }
}

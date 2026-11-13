/**
 * 企业业务后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-automation / dasep-knowledge。
 *
 * 职责：
 * 1. 打开**应用业务库**（`~/.dasep/storage/dasep.db`，与本地向量库**同文件**）；
 * 2. 挂模块 RPC channel `dasep-business`（前端表格页 / 系统左树取数）；
 * 3. 挂**模块审核 channel** `dasep.business.approval`（裁决 / 撤回 / 查询 / 过期）；
 * 4. 注册业务写类工具声明进统一审批中枢（判定真源 + 策略 + assets）；
 * 5. **模块审批注册**：把本模块写工具（4 平台表工具 + 20 条业务写工具声明）挂到模块审核注册表，
 *    dispatch = `approval/dispatch.ts#businessDispatchHandler`（判定 + 建单 / C3d 短路）；
 * 6. 工具面注册：把 4 个平台表工具注册进 `ctx.tools`（DSH 工具面，模型可直接调用）。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createAppDbAt } from '@dasep-ai/storage'
import { getDefaultLogger, getDbRoot, type DasepContext, BUSINESS_TABLE_TOOL_IDS } from '@dasep-ai/common'
import {
    createModuleApprovalRegistry,
    getApprovalCenter,
    getModuleApprovalRegistry,
    registerModuleChannel,
    setModuleApprovalRegistry,
    type ModuleRpcContext,
} from '@dasep-ai/core'
import { registerConnectorTools } from '@dasep-plugins/connector-core'
import { BUSINESS_CHANNEL, businessChannelMethods } from './business-rpc.js'
import {
    BUSINESS_APPROVAL_CHANNEL,
    businessApprovalChannelMethods,
    buildBusinessWriteRegistrations,
    businessDispatchHandler,
    registerBusinessTools,
} from './approval/index.ts'
import { ACTIONS } from './tools/business-table-tools.ts'
import { executeLocal } from './approval-runner.ts'
// openapi-forge（业务系统 / 本地连接器）：表定义在 schema.ts，工具注册在 register.ts，db 注入 connector.ts
import { ensureBusinessSystemSchema } from './openapi-forge/schema.ts'
import { setForgeDb, type ToolRegistry } from './openapi-forge/connector.ts'
import { registerForgeModuleTools } from './openapi-forge/register.ts'

export const name = 'dasep-business-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）+ tools（注册工具面）。 */
export const inject = ['webServer', 'connection', 'tools']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-business-store')

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

/**
 * 装配：开库 → 挂双 channel → 注册写类声明进审批中枢 → 模块审批注册 → 工具面注册。
 * @returns 卸载函数（卸两条路由 + 关连接）。生命周期由装配器（dasep-module-backend host 插件）收集。
 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()

    // ① 业务系统 / 本地连接器：幂等建表 + 注入 db（供连接器桥落 dasep_business_system 行）
    await ensureBusinessSystemSchema(db)
    setForgeDb(db)

    // ② 模块 RPC channel（前端取数）
    const rpcDispose = registerModuleChannel(ctx, BUSINESS_CHANNEL, businessChannelMethods())
    // ② 模块审核 channel（裁决 / 撤回 / 查询 / 过期）
    const approvalDispose = registerModuleChannel(ctx, BUSINESS_APPROVAL_CHANNEL, businessApprovalChannelMethods())
    // ③ 注册业务写类工具声明进统一审批中枢（判定真源 + 策略 + assets；中枢未就绪记 warn 跳过）
    registerBusinessTools(getApprovalCenter())

    // ④ 模块审批注册（单例双向兜底：Host 未装配时 backend 自持有；后到者 get 同一实例）
    if (getModuleApprovalRegistry() === null) {
      setModuleApprovalRegistry(createModuleApprovalRegistry())
    }
    const reg = getModuleApprovalRegistry()
    const registeredToolIds = [...BUSINESS_TABLE_TOOL_IDS, ...buildBusinessWriteRegistrations().map((r) => r.toolId)]
    if (reg !== null) {
      reg.register({
        moduleId: 'dasep.business',
        approvalChannel: BUSINESS_APPROVAL_CHANNEL,
        toolIds: registeredToolIds,
        dispatch: businessDispatchHandler,
        executeLocal,
      })
    }

    // ⑤ 工具面注册：4 个平台业务表工具（list/export/update/delete）进 ctx.tools
    //    backend 注入了 'tools'，运行时 ctx 即 DSH cordis 上下文（含 ctx.tools.register）；
    //    ModuleRpcContext 是结构化最小类型，按 DasepContext 投给桥接（与桌面 host 同款调用）。
    registerConnectorTools(ctx as unknown as DasepContext, ACTIONS, { request_timeout_ms: 15000 })

    // ⑥ openapi-forge 工具面：契约生产 6 工具 + 连接器管理 4 工具（绑 openapi-forge 技能 when 准入），
    //    并恢复已部署系统的 op 工具（DSH 重启后无需重新部署）。ctx.tools 已由顶层 inject 就绪。
    registerForgeModuleTools(ctx as unknown as { tools?: ToolRegistry })

    log().debug(
        `企业业务就绪：${dbPath}；RPC channel=${BUSINESS_CHANNEL}；模块审核 channel=${BUSINESS_APPROVAL_CHANNEL}；`
        + `工具注册=${ACTIONS.length}；模块审批注册=${registeredToolIds.length}`,
        {
            where: `${WHERE.file}#apply()`,
            dbPath,
            channel: BUSINESS_CHANNEL,
            approvalChannel: BUSINESS_APPROVAL_CHANNEL,
            toolCount: ACTIONS.length,
        },
    )
    return async () => {
        rpcDispose()
        approvalDispose()
        await db.close()
    }
}

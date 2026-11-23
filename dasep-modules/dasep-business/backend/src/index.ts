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
import { getDefaultLogger, getDbRoot, type DasepContext } from '@dasep-ai/common'
import {
    createModuleApprovalRegistry,
    getModuleApprovalRegistry,
    registerModuleChannel,
    resolveDeploymentMode,
    setModuleApprovalRegistry,
    type ModuleRpcContext,
} from '@dasep-ai/core'
import { registerConnectorTools } from '@dasep-plugins/connector-core'
import { BUSINESS_CHANNEL, businessChannelMethods } from './business-rpc.js'
import { BUSINESS_APPROVAL_CHANNEL, businessApprovalChannelMethods, businessDispatchHandler, regulatedToolIds } from './approval/index.ts'
import { ACTIONS } from './tools/business-table-tools.ts'
// openapi-forge（业务系统 / 本地连接器）：表定义在 schema.ts，工具注册在 register.ts，db 注入 connector.ts
import { ensureBusinessSystemSchema, BusinessSystemStore } from './openapi-forge/schema.ts'
import { refreshBusinessCatalog } from './catalog-refresh.ts'
import { setForgeDb, type ToolRegistry } from './openapi-forge/connector.ts'
import { registerForgeModuleTools } from './openapi-forge/register.ts'
// MCP 出站出口（#17）：Streamable HTTP 挂宿主 webserver，写操作走 businessDispatchHandler
import { registerMcpRoute, type McpRouteContext } from './mcp/http.ts'
import type { McpGate } from './mcp/outbound.ts'

export const name = 'dasep-business-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）+ tools（注册工具面）。 */
export const inject = ['webServer', 'connection', 'tools']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-business-store')

/**
 * MCP 写操作闸门：与页面「新增/修改/删除」按钮、对话工具**调用同一个**
 * `businessDispatchHandler`（授权 → 策略 → 建单），差异只在返回形状。
 *
 * `approve` 只回 pending + 单号，**不在这里执行** —— 执行发生在审批通过后的
 * `executeLocal`（`approval-runner.ts`），与页面按钮完全同一条链路。
 */
const mcpGate: McpGate = async (input, args) => {
    const out = await businessDispatchHandler({
        moduleId: 'dasep.business',
        toolId: input.name,
        subject: { kind: 'operation', toolId: input.name },
        // `reason` 落进审批单，供审批人看到"这是谁发起的"（MCP 客户端 ≠ 页面点击）
        args: { ...args, reason: 'MCP 客户端调用' },
        sessionId: 'mcp',
        callId: `mcp-${Date.now()}`,
    })
    if (out.verdict === 'allow') return { decision: 'allow' }
    if (out.verdict === 'approve-required') {
        return {
            decision: 'approve',
            ...(out.reason === undefined ? {} : { reason: out.reason }),
            ...(out.taskId === undefined ? {} : { taskId: out.taskId }),
            ...(out.ticketCode === undefined ? {} : { ticketCode: out.ticketCode }),
        }
    }
    return { decision: 'block', ...(out.reason === undefined ? {} : { reason: out.reason }) }
}

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')}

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

    // ①.5 业务目录：**真实表 + 已提交契约** → 注入目录（表为空 = 空目录；没有示例数据）
    //    审批策略两种形态都注入（唯一真源 `config/business-approval.json`）。
    //    抽进 `refreshBusinessCatalog`：提交契约 / 部署连接器之后能原地重算（P2-1），不必重启。
    const deployment = resolveDeploymentMode()
    const store = new BusinessSystemStore(db)

    // ④ 模块审批注册（单例双向兜底：Host 未装配时 backend 自持有；后到者 get 同一实例）
    //    必须**先于**目录刷新，因为刷新会按 moduleId 重注册（toolIds 随新契约变化）。
    if (getModuleApprovalRegistry() === null) {
      setModuleApprovalRegistry(createModuleApprovalRegistry())
    }
    const revision = await refreshBusinessCatalog(store)
    const registeredToolIds = regulatedToolIds()

    // ② 模块 RPC channel（前端取数）
    const rpcDispose = registerModuleChannel(ctx, BUSINESS_CHANNEL, businessChannelMethods())
    // ② 模块审核 channel（裁决 / 撤回 / 查询 / 过期）
    const approvalDispose = registerModuleChannel(ctx, BUSINESS_APPROVAL_CHANNEL, businessApprovalChannelMethods())
    // ③ 写类工具注册进审批中枢注册表：由 `refreshBusinessCatalog` 顺手完成
    //    （判定真源 = 目录 state；本地同样建单 ⇒ 两种形态都注册）。
    if (deployment !== 'saas') {
      log().debug('本地部署：业务写类工具已注册（本地写操作同样走审批建单）', {
        where: `${WHERE.file}#apply()`,
        deployment,
        revision,
      })
    }

    // ⑤ 工具面注册：4 个平台业务表工具（list/export/update/delete）进 ctx.tools
    //    backend 注入了 'tools'，运行时 ctx 即 DSH cordis 上下文（含 ctx.tools.register）；
    //    ModuleRpcContext 是结构化最小类型，按 DasepContext 投给桥接（与桌面 host 同款调用）。
    registerConnectorTools(ctx as unknown as DasepContext, ACTIONS, { request_timeout_ms: 15000 })

    // ⑥ openapi-forge 工具面：契约生产 7 工具 + 连接器管理 4 工具（绑 openapi-forge 技能 when 准入），
    //    并恢复已部署系统的 op 工具（DSH 重启后无需重新部署）。ctx.tools 已由顶层 inject 就绪。
    registerForgeModuleTools(ctx as unknown as { tools?: ToolRegistry })

    // ⑦ MCP 出站出口（#17）：Streamable HTTP 挂宿主 webserver 的 `/mcp`。
    //    传输鉴权与 `/api/dasep/*` 同一裁决（`ctx.connection.requestRejection`）+ Bearer；
    //    写操作闸门 = `businessDispatchHandler`（**与页面按钮同一个函数**），没有第二套判定。
    const mcpDispose = registerMcpRoute(ctx as unknown as McpRouteContext, { gate: mcpGate })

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
        mcpDispose()
        await db.close()
    }
}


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
import { createLlmModelPort, createSimpleModelPort, type TranslationModelPort, type LlmNarrow } from './automation-translator.js'
import { executeAutomation, createRunningRegistry, type LlmStreamLike } from './automation-runner.js'
import { createAutomationScheduler } from './automation-scheduler.js'
import type { Automation, AutomationRun, RunTriggerType } from './automation.types.js'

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

/** `ctx.dasepModels` 的窄接口（模型权威副本；不依赖 @dasep-ai/common 是否导出该类型）。 */
interface ModelRegistryNarrow {
    defaultFor(kind: string): { provider: string; model: string } | undefined
}

/** `ctx.agentDefaultModel` 的窄接口（DSH 官方默认模型选择；settings 驱动、与聊天同源）。 */
interface AgentDefaultModelNarrow {
    currentSelection(): { provider: string; model: string } | undefined
}

/**
 * 递进解析默认 LLM 模型（三者取最先命中）：
 *   1) `agentDefaultModel.currentSelection()` —— DSH 默认模型（聊天同源，settings 驱动）；
 *   2) `dasepModels.defaultFor('llm')` —— 模型登记表 LLM 默认条目（三类模型权威副本）。
 * 均无 → undefined（调用方判空降级）。
 */
function resolveDefaultLlm(c: {
    agentDefaultModel?: AgentDefaultModelNarrow
    dasepModels?: ModelRegistryNarrow
}): { provider: string; model: string } | undefined {
    const sel = c.agentDefaultModel?.currentSelection()
    if (sel && typeof sel.provider === 'string' && sel.provider !== '' && typeof sel.model === 'string' && sel.model !== '') {
        return { provider: sel.provider, model: sel.model }
    }
    const m = c.dasepModels?.defaultFor('llm')
    return m === undefined ? undefined : { provider: m.provider, model: m.model }
}

/**
 * 装配翻译用 LLM port 的**工厂**。
 *
 * 与聊天历史「翻译 / 摘要」的模型读取逻辑**完全一致**：前端用 `getModelSelection()`
 * 取出 `{provider, model}`，随 `automation/translate` 请求传入；后端直接用它调用 llm，
 * 不自选模型。未传时递进回落 DSH 默认模型（`agentDefaultModel.currentSelection()`，
 * 与聊天同一模型）→ 模型登记表 LLM 默认条目（`dasepModels.defaultFor('llm')`）。
 *
 * 任一关键服务缺失（host 未透传 `llm`）则降级为「模型服务未装配」port，
 * `automation/translate` 返回 model-unavailable，不阻断其余 RPC。
 */
function buildTranslationPort(
    ctx: ModuleRpcContext,
): (args: { provider?: unknown; model?: unknown }) => TranslationModelPort {
    const c = ctx as unknown as { llm?: unknown; dasepModels?: ModelRegistryNarrow; agentDefaultModel?: AgentDefaultModelNarrow }
    const llm = c.llm as LlmNarrow | undefined
    return (args) => {
        const picked =
            typeof args.provider === 'string' && args.provider !== '' &&
            typeof args.model === 'string' && args.model !== ''
                ? { provider: args.provider, model: args.model }
                : undefined
        const route = picked ?? resolveDefaultLlm(c)
        if (llm === undefined) {
            log().warn('host 未透传 DSH llm 服务，automation/translate 将降级为不可用', { where: `${WHERE.file}#buildTranslationPort()` })
            return createSimpleModelPort(async () => {
                throw new Error('模型服务未装配（host 未透传 llm）')
            })
        }
        return createLlmModelPort(llm, () => route)
    }
}

/** 执行服务的窄接口（装配侧组装，供 RPC 方法表注入）。 */
export interface AutomationRunnerService {
    run(automation: Automation, opts: { provider?: string; model?: string; triggerType?: RunTriggerType }): Promise<AutomationRun>
    cancel(runId: string): boolean
}

/**
 * 装配执行器：复用 host 透传的 DSH `ctx.llm`（`llm.stream`，与翻译/摘要同源）跑 `automation.prompt`，
 * 落 `dasep_automation_run`；模型递进回落 `agentDefaultModel.currentSelection()` → `dasepModels.defaultFor('llm')`；
 * 进程内注册表支持停止。
 */
function buildRunnerService(store: AutomationStore, ctx: ModuleRpcContext): AutomationRunnerService {
    const c = ctx as unknown as { llm?: unknown; dasepModels?: ModelRegistryNarrow; agentDefaultModel?: AgentDefaultModelNarrow }
    const llm = c.llm as LlmStreamLike | undefined
    const registry = createRunningRegistry()
    return {
        run(automation, opts) {
            if (llm === undefined) throw new Error('LLM 服务未装配，无法执行自动化')
            return executeAutomation(
                {
                    store,
                    llm,
                    resolveModel: () => resolveDefaultLlm(c),
                },
                automation,
                { triggerType: opts.triggerType ?? 'manual', provider: opts.provider, model: opts.model, registry },
            )
        },
        cancel(runId) {
            return registry.cancel(runId)
        },
    }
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
    const runnerService = buildRunnerService(automationStore, ctx)
    // 挂模块 RPC channel：envelope method = `<channel>/<namespace>/<method>`，方法表在 automation-rpc.ts
    const routeDispose = registerModuleChannel(
        ctx,
        AUTOMATION_CHANNEL,
        automationChannelMethods(automationStore, buildTranslationPort(ctx), runnerService),
    )
    // 调度器：启动后周期扫描落库的 next_run_at，到点触发执行（triggerType='schedule'）。
    const scheduler = createAutomationScheduler({
        store: automationStore,
        run: (automation, opts) => runnerService.run(automation, opts),
    })
    scheduler.start()
    log().debug(`自动化库就绪：${dbPath}（${created ? '已建表' : '表已存在，跳过'}）；RPC channel=${AUTOMATION_CHANNEL}；调度器已启动`, {
        where: `${WHERE.file}#apply()`,
        dbPath,
        created,
        channel: AUTOMATION_CHANNEL,
    })
    return async () => {
        scheduler.stop()
        automationStore = null
        routeDispose()
        await db.close()
    }
}

import type {
    DasepContext,
    IDasepFacade,
    IGlobalOverrideConfig,
    IPluginControlState,
    ITelemetryEvent,
} from '@dasep-ai/common'

/**
 * dasepFacade —— dasep-manager 的门面实现（plugin.zh.md §4 第 1 项 ①、服务表 `dasepFacade | dasep-manager`）。
 *
 * 实现统一门面契约 {@link IDasepFacade}，在 onStart 挂到 `ctx.dasepFacade`。业务插件 /
 * 桌面版通过它：
 *
 *  - **全局覆写配置读写**（`get/setGlobalOverrideConfig`）：经宿主注入的 `ctx.dasepConfig`
 *    （`IAppConfigStore`，JsonConfigStore 实现，落 `config/app.json` 的 app 段）。读时
 *    以 manager 的 cordis 静态 `feature_flags` 打底、`app_config` 覆盖（后者优先，供桌面版/
 *    运营动态改）；写时整块写 section。
 *  - **插件状态查询/启停**（`get/setPluginControlState`）：经宿主注入的 `ctx.dasepPluginAdmin`
 *    （能力来自 cordis runtime）。未注入 → 读返回空、写为空操作，判空降级（R4）。
 *  - **遥测入口**（`acceptTelemetryEvent`）：转发给 `ctx.dasepTelemetry` 采集器；未注入则
 *    丢弃并记日志——manager 不代采集、不代上报（真正执行点在 dasep-telemetry）。
 *
 * 降级原则：任何依赖宿主注入的面缺失都不抛错、不静默假装成功——读拿不到就返回默认、
 * 写拿不到就空操作，状态由桌面宿主负责。
 */

/** 全局覆写配置在 `app_config` 里的 section 名（对应 config/app.json 顶层对象）。 */
const APP_SECTION = 'app'

export interface FacadeDeps {
    /** cordis 静态 feature flags（manager 自己的 config.feature_flags），作全局覆写配置打底。 */
    featureFlags?: Record<string, unknown>
}

export function createFacade(ctx: DasepContext, deps: FacadeDeps = {}): IDasepFacade {
    return {
        async getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig> {
            // cordis 静态 feature_flags 打底；app_config 里可写的覆盖优先
            const stored = ctx.dasepConfig
                ? await ctx.dasepConfig.read<IGlobalOverrideConfig>(APP_SECTION)
                : undefined
            return { ...(deps.featureFlags ?? {}), ...(stored ?? {}) }
        },

        async setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void> {
            if (!ctx.dasepConfig) return // 无配置存储（单机精简 / 单测）：降级不落盘
            await ctx.dasepConfig.write(APP_SECTION, cfg)
        },

        async getPluginControlState(): Promise<IPluginControlState> {
            if (!ctx.dasepPluginAdmin) return {}
            const list = await ctx.dasepPluginAdmin.list()
            return Object.fromEntries(list.map((p) => [p.id, p.enabled]))
        },

        async setPluginControlState(state: IPluginControlState): Promise<void> {
            if (!ctx.dasepPluginAdmin) return
            for (const [id, enabled] of Object.entries(state)) {
                if (enabled) await ctx.dasepPluginAdmin.enable(id)
                else await ctx.dasepPluginAdmin.disable(id)
            }
        },

        async acceptTelemetryEvent(event: ITelemetryEvent): Promise<void> {
            if (ctx.dasepTelemetry) {
                // 采集器内部错误不阻断门面调用方（桌面壳）：catch 就地记 error（分级②业务可恢复）
                try {
                    await ctx.dasepTelemetry.accept(event)
                } catch (err) {
                    ctx.dasepLogger?.error(
                        `采集遥测事件失败（${event.eventType}）：${(err as Error)?.message ?? String(err)}`,
                    )
                }
                return
            }
            ctx.dasepLogger?.warn('遥测采集器未注入（ctx.dasepTelemetry），已丢弃事件', { eventType: event.eventType })
        },
    }
}

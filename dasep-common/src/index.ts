/**
 * dasep-common —— 基础工具、常量、抽象接口类型（契约层）。
 * 定位：尽量零 runtime 依赖。不引入 sqlite/缓存实现，不实例化存储对象。
 * 存储的具体实现位于独立顶层包 `dasep-storage`。
 */

// ---------- 本包核心契约：路径 + 常量 + 存储接口 ----------
export * from './types/storage.types.ts'
export * from './constants/index.ts'
export * from './paths.ts'

// ---------- 迁移自 plugins/dasep-common 的既有契约（保持导出兼容） ----------
export * from './types/cordis-augment.ts'
export * from './types/dsh-host.types.ts'
export * from './types/connectors-types.ts'
export * from './types/model.types.ts'
export * from './http/dasep-client.ts'
export * from './utils/lifecycle.ts'

/** 遥测事件（业务插件 → 遥测监控 上报的最小载荷）。 */
export interface ITelemetryEvent {
    eventType: string
    timestamp: number
    payload: Record<string, any>
}

export interface IGlobalOverrideConfig {
    [key: string]: any
}

export interface IPluginControlState {
    [pluginId: string]: boolean
}

/**
 * IDasepFacade：统一门面契约。
 * 两套实现：HttpDasepImp（云端 HTTP）/ LocalBackendImp（本地后端代理）。
 * 所有业务插件只依赖该接口，不感知底层是 HTTP 还是本地存储。
 */
export interface IDasepFacade {
    getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig>
    setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void>

    getPluginControlState(): Promise<IPluginControlState>
    setPluginControlState(state: IPluginControlState): Promise<void>

    acceptTelemetryEvent(event: ITelemetryEvent): Promise<void>
}

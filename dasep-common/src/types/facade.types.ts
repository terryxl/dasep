/**
 * 门面契约（dasep-common / types）
 *
 * 统一门面：业务插件只依赖 IDasepFacade，不感知底层是云端 HTTP 还是本地后端。
 * 从 index.ts 迁出——根 index.ts 只做再导出，不放内部声明。
 *
 * `dasep-manager` 是 `dasepFacade` 的实现者（plugin.zh.md 服务表：`dasepFacade | dasep-manager | L0`）：
 * onStart 时把本模块 {@link IDasepFacade} 的实现挂到 `ctx.dasepFacade`，供业务插件 / 桌面版调用。
 */

/** 遥测事件（业务插件 → 遥测监控 上报的最小载荷） */
export interface ITelemetryEvent {
    eventType: string;
    timestamp: number;
    payload: Record<string, any>;
}

/** 管控面下发的全局覆盖配置（降级限流策略、护栏策略、各类开关等） */
export interface IGlobalOverrideConfig {
    [key: string]: any;
}

/** 插件启停状态 */
export interface IPluginControlState {
    [pluginId: string]: boolean;
}

/**
 * IDasepFacade：统一门面契约。
 * 两套实现：HttpDasepImp（云端 HTTP） / LocalBackendImp（本地后端代理）。
 * 所有业务插件只依赖该接口，不感知底层是 HTTP 还是本地存储。
 * `dasep-manager` 的本地实现由 {@link DasepFacadeLocal}（facade.ts）承担。
 */
export interface IDasepFacade {
    getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig>;
    setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void>;

    getPluginControlState(): Promise<IPluginControlState>;
    setPluginControlState(state: IPluginControlState): Promise<void>;

    acceptTelemetryEvent(event: ITelemetryEvent): Promise<void>;
}

/** dasep 插件状态（宿主注入的插件管理面返回）。 */
export interface DasepPluginInfo {
    /** 插件 id（与 cordis.yml 一致） */
    id: string
    /** 是否已在加载清单中启用 */
    enabled: boolean
    /** 当前是否已加载运行 */
    running: boolean
}

/**
 * 插件状态查询 / 启停（宿主注入）。真正能力来自 cordis runtime（`ctx.registry` 等），
 * dasep 只在 `dasep-manager` 的 facade 里包一层；未注入时 `facade.plugins` 判空降级（R4）。
 */
export interface DasepPluginAdmin {
    list(): Promise<DasepPluginInfo[]>
    enable(id: string): Promise<void>
    disable(id: string): Promise<void>
}

/**
 * 遥测采集入口（宿主 / dasep-telemetry 注入 `ctx.dasepTelemetry`）。
 * `dasep-manager` 的 facade 在 `acceptTelemetryEvent` 里转发给它；未注入则丢弃并记日志，
 * 不代采集、不代上报（真正执行点在 dasep-telemetry）。
 */
export interface DasepTelemetryCollector {
    accept(event: ITelemetryEvent): void | Promise<void>
}

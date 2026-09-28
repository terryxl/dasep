/**
 * 门面契约（dasep-common / types）
 *
 * 统一门面：业务插件只依赖 IDasepFacade，不感知底层是云端 HTTP 还是本地后端。
 * 从 index.ts 迁出——根 index.ts 只做再导出，不放内部声明。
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
 */
export interface IDasepFacade {
    getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig>;
    setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void>;
    getPluginControlState(): Promise<IPluginControlState>;
    setPluginControlState(state: IPluginControlState): Promise<void>;
    acceptTelemetryEvent(event: ITelemetryEvent): Promise<void>;
}
//# sourceMappingURL=facade.types.d.ts.map
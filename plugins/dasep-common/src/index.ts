export interface ITelemetryEvent {
    eventType: string
    timestamp: number
    payload: Record<string, any>
  }

export * from './types/cordis-augment.ts';

export * from "./types/connectors-types.ts"
  
  export interface IGlobalOverrideConfig {
    [key: string]: any
  }
  
  export interface IPluginControlState {
    [pluginId: string]: boolean
  }
  
  /**
   * IDasepFacade：统一门面契约
   * 两套实现：HttpDasepImp(云端HTTP) / LocalBackendImp(本地后端代理)
   * 所有业务插件只依赖该接口，不感知底层是HTTP还是本地存储
   */
  export interface IDasepFacade {
    getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig>
    setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void>
  
    getPluginControlState(): Promise<IPluginControlState>
    setPluginControlState(state: IPluginControlState): Promise<void>
  
    acceptTelemetryEvent(event: ITelemetryEvent): Promise<void>
  }
  
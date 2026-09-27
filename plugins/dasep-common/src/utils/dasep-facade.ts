import type { ITelemetryEvent } from '../types/telemetry.types.ts'

export interface IDasepFacade {
    getGlobalOverrideConfig(): Promise<Record<string,any>>
    setGlobalOverrideConfig(cfg:Record<string,any>): Promise<void>
  
    getPluginControlState(): Promise<Record<string,boolean>>
    setPluginControlState(state:Record<string,boolean>): Promise<void>
  
    acceptTelemetryEvent(evt: ITelemetryEvent): Promise<void>
  }
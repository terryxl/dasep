// import {
//     IDasepFacade,
//     ITelemetryEvent,
//     IGlobalOverrideConfig,
//     IPluginControlState
//   } from "dasep-common"
//   import { ILocalBackend } from "../interface"
  
//   /**
//    * LocalBackendImp：实现 IDasepFacade 契约
//    * dasep-local-backend 插件对外暴露 dasepFacade 服务，给业务插件消费
//    */
//   export class LocalBackendImp implements IDasepFacade {
//     private svc: ILocalBackend
  
//     constructor(svc: ILocalBackend) {
//       this.svc = svc
//     }
  
//     async getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig> {
//       return await this.svc.getGlobalOverrideConfig()
//     }
  
//     async setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void> {
//       await this.svc.setGlobalOverrideConfig(cfg)
//     }
  
//     async getPluginControlState(): Promise<IPluginControlState> {
//       return await this.svc.getPluginControlState()
//     }
  
//     async setPluginControlState(state: IPluginControlState): Promise<void> {
//       await this.svc.setPluginControlState(state)
//     }
  
//     async acceptTelemetryEvent(event: ITelemetryEvent): Promise<void> {
//       await this.svc.acceptTelemetryEvent(event)
//     }
//   }  
// import {
//     ILocalBackend,
//     IGlobalOverrideConfig,
//     IPluginControlState,
//     ITelemetryEvent,
//     BackendStoreConfig
//   } from "./interface"
//   import { createFileDriver, createSqliteDriver, createMysqlDriver } from "./driver"
//   import { BaseDriver } from "./driver/base"
  
//   const NS_OVERRIDE = "global_override"
//   const NS_PLUGIN_STATE = "plugin_control"
//   const NS_TELEMETRY = "telemetry"
//   const NS_FILE = "local_file"
  
//   export class LocalBackendService implements ILocalBackend {
//     private cfg: BackendStoreConfig
  
//     private fileDriver?: BaseDriver
//     private sqliteDriver?: BaseDriver
//     private mysqlDriver?: BaseDriver
  
//     constructor(cfg: BackendStoreConfig) {
//       this.cfg = cfg
//     }
  
//     async start() {
//       if (this.cfg.fileStore.enable) {
//         this.fileDriver = createFileDriver(this.cfg.fileStore)
//         await this.fileDriver.init()
//       }
  
//       if (this.cfg.sqliteStore.enable) {
//         this.sqliteDriver = createSqliteDriver(this.cfg.sqliteStore)
//         await this.sqliteDriver.init()
//       }
  
//       if (this.cfg.mysqlStore.enable) {
//         this.mysqlDriver = createMysqlDriver(this.cfg.mysqlStore)
//         await this.mysqlDriver.init()
//       }
//     }
  
//     async stop() {
//       if (this.fileDriver) await this.fileDriver.close()
//       if (this.sqliteDriver) await this.sqliteDriver.close()
//       if (this.mysqlDriver) await this.mysqlDriver.close()
//     }
  
//     async getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig> {
//       if (!this.mysqlDriver) {
//         throw new Error("mysqlStore not enabled, cannot read global override config")
//       }
  
//       const val = await this.mysqlDriver.get(NS_OVERRIDE, "cfg")
//       if (!val) return {}
  
//       return val as IGlobalOverrideConfig
//     }
  
//     async setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void> {
//       if (!this.mysqlDriver) {
//         throw new Error("mysqlStore not enabled, cannot set global override config")
//       }
  
//       await this.mysqlDriver.set(NS_OVERRIDE, "cfg", cfg)
//     }
  
//     async getPluginControlState(): Promise<IPluginControlState> {
//       if (!this.mysqlDriver) {
//         throw new Error("mysqlStore not enabled, cannot read plugin control state")
//       }
  
//       const val = await this.mysqlDriver.get(NS_PLUGIN_STATE, "state")
//       if (!val) return {}
  
//       return val as IPluginControlState
//     }
  
//     async setPluginControlState(state: IPluginControlState): Promise<void> {
//       if (!this.mysqlDriver) {
//         throw new Error("mysqlStore not enabled, cannot set plugin control state")
//       }
  
//       await this.mysqlDriver.set(NS_PLUGIN_STATE, "state", state)
//     }
  
//     async acceptTelemetryEvent(event: ITelemetryEvent): Promise<void> {
//       if (!this.sqliteDriver) {
//         throw new Error("sqliteStore not enabled, cannot accept telemetry event")
//       }
  
//       await this.sqliteDriver.appendList(NS_TELEMETRY, event)
//     }
  
//     async writeFile(key: string, content: string | Buffer): Promise<void> {
//       if (!this.fileDriver) {
//         throw new Error("fileStore not enabled, cannot write file")
//       }
  
//       await this.fileDriver.set(NS_FILE, key, content)
//     }
  
//     async readFile(key: string): Promise<Buffer | null> {
//       if (!this.fileDriver) {
//         throw new Error("fileStore not enabled, cannot read file")
//       }
  
//       const v = await this.fileDriver.get(NS_FILE, key)
//       if (v === undefined) return null
  
//       return v as Buffer
//     }
//   }  
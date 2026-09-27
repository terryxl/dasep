// import {
//     ITelemetryEvent,
//     IGlobalOverrideConfig,
//     IPluginControlState
//   } from "dasep-common"
  
//   export interface ILocalBackend {
//     getGlobalOverrideConfig(): Promise<IGlobalOverrideConfig>
//     setGlobalOverrideConfig(cfg: IGlobalOverrideConfig): Promise<void>
  
//     getPluginControlState(): Promise<IPluginControlState>
//     setPluginControlState(state: IPluginControlState): Promise<void>
  
//     acceptTelemetryEvent(event: ITelemetryEvent): Promise<void>
  
//     writeFile(key: string, content: string | Buffer): Promise<void>
//     readFile(key: string): Promise<Buffer | null>
//   }
  
//   export interface IStorageDriver {
//     init(): Promise<void>
//     close(): Promise<void>
//     set(namespace: string, key: string, value: unknown): Promise<void>
//     get(namespace: string, key: string): Promise<unknown>
//     appendList(namespace: string, value: unknown): Promise<void>
//   }
  
//   export type FileStoreConfig = {
//     enable: boolean
//     base_path?: string
//   }
  
//   export type SqliteStoreConfig = {
//     enable: boolean
//     sqlite_path?: string
//   }
  
//   export type MysqlStoreConfig = {
//     enable: boolean
//     mysql_host?: string
//     mysql_port?: number
//     mysql_user?: string
//     mysql_password?: string
//     mysql_database?: string
//     mysql_table_prefix?: string
//   }
  
//   export type BackendStoreConfig = {
//     fileStore: FileStoreConfig
//     sqliteStore: SqliteStoreConfig
//     mysqlStore: MysqlStoreConfig
//   }  
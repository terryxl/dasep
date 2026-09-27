// import { Context } from "cordis"
// import { LocalBackendService } from "./service"
// import { BackendStoreConfig, ILocalBackend } from "./interface"
// import { IDasepFacade } from "dasep-common"
// import { LocalBackendImp } from "./local-facade-impl"

// declare module "cordis" {
//   interface Services {
//     localBackend: ILocalBackend
//     dasepFacade: IDasepFacade | undefined
//   }
// }

// export const name = "dasep-local-backend"

// export interface Config {
//   fileStore: {
//     enable: boolean
//     base_path?: string
//   }
//   sqliteStore: {
//     enable: boolean
//     sqlite_path?: string
//   }
//   mysqlStore: {
//     enable: boolean
//     mysql_host?: string
//     mysql_port?: number
//     mysql_user?: string
//     mysql_password?: string
//     mysql_database?: string
//     mysql_table_prefix?: string
//   }
// }

// export function apply(ctx: Context, cfg: Config) {
//   const svc = new LocalBackendService(cfg as BackendStoreConfig)
//   let facade: LocalBackendImp | undefined

//   ctx.on("start", async () => {
//     await svc.start()

//     ctx.provide("localBackend", svc)

//     facade = new LocalBackendImp(svc)
//     ctx.provide("dasepFacade", facade)
//   })

//   ctx.on("stop", async () => {
//     await svc.stop()
//     facade = undefined
//   })
// }

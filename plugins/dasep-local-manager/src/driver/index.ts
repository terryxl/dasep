// import { BaseDriver } from "./base"
// import { FileDriver } from "./file-driver"
// import { SqliteDriver } from "./sqlite-driver"
// import { MysqlDriver } from "./mysql-driver"
// import {FileStoreConfig,MysqlStoreConfig,SqliteStoreConfig} from "../interface"

// export function createFileDriver(cfg:FileStoreConfig):BaseDriver{
//   if(!cfg.base_path) throw new Error("file base_path required")
//   return new FileDriver(cfg)
// }

// export function createSqliteDriver(cfg:SqliteStoreConfig):BaseDriver{
//   if(!cfg.sqlaaite_path) throw new Error("sqlite_path required")
//   return new SqliteDriver(cfg)
// }

// export function createMysqlDriver(cfg:MysqlStoreConfig):BaseDriver{
//   if(!cfg.mysql_host || !cfg.mysql_database) throw new Error("mysql host/database required")
//   return new MysqlDriver(cfg)
// }
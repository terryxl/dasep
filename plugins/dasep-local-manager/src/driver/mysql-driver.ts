// import { BaseDriver } from "./base"
// import { DriverConfig } from "../interface"

// export class MysqlDriver extends BaseDriver {
//   private config: DriverConfig
//   constructor(cfg: DriverConfig) {
//     if (!cfg.mysql_host || !cfg.mysql_database) {
//       throw new Error("mysql host/database required for mysql driver")
//     }
//     this.config = cfg
//   }
//   async init(): Promise<void> {
//     //todo 建立mysql连接，初始化数据表
//   }
//   async close(): Promise<void> {
//     //todo 释放连接池
//   }
//   async set(namespace: string, key: string, value: unknown): Promise<void> {
//     //todo kv写入
//   }
//   async get(namespace: string, key: string): Promise<unknown> {
//     //todo kv读取
//     return null
//   }
//   async appendList(namespace: string, value: unknown): Promise<void> {
//     //todo 插入遥测事件
//   }
// }

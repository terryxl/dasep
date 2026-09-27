// import { BaseDriver } from "./base"
// import { DriverConfig } from "../interface"

// export class SqliteDriver extends BaseDriver {
//   private path: string
//   constructor(cfg: DriverConfig) {
//     if (!cfg.sqlite_path) throw new Error("sqlite_path required for sqlite driver")
//     this.path = cfg.sqlite_path
//   }
//   async init(): Promise<void> {
//     //todo 创建表：kv表 + telemetry事件表
//   }
//   async close(): Promise<void> {
//     //todo 关闭db连接
//   }
//   async set(namespace: string, key: string, value: unknown): Promise<void> {
//     //todo 序列化value存入kv
//   }
//   async get(namespace: string, key: string): Promise<unknown> {
//     //todo 查询kv
//     return null
//   }
//   async appendList(namespace: string, value: unknown): Promise<void> {
//     //todo 插入遥测事件记录
//   }
// }
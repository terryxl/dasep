/**
 * 数字员工的持久层（模块私有）。
 *
 * 为什么在模块里而不在 `dasep-storage`：数字员工是**可选模块**，不装这个模块时
 * 19 张 `dasep_*` 表、11 个 DAO 一行都不该进公共包（2026-10-29 按模块自包含原则收回）。
 * 公共的 DB 连接与所有模块共用的表仍在 `@dasep-ai/storage`；本目录只 import 它的
 * `IAppDb` 契约与 `getDbRoot` 之类的基础设施。
 *
 * 表结构与迁移：`digital-employee-schema.ts` 的 `ensureDigitalEmployeeSchema` 只在
 * 模块 apply 时调用 —— 「不装模块 = 不建表」，这正是把 DDL 收进模块的收益。
 */
export * from './digital-employee-schema.ts'
export * from './employee-store.ts'
export * from './employee-market-store.ts'
export * from './mailbox-store.ts'
export * from './task-board-store.ts'
export * from './chat-store.ts'
export * from './meeting-store.ts'
export * from './audit-store.ts'
export * from './im-bridge-store.ts'
export * from './lead-intent-store.ts'
export * from './personal-task-store.ts'
// G1（2026-11-01）：常驻职责（Routine）DAO + 事件入队。
export * from './routine-store.ts'

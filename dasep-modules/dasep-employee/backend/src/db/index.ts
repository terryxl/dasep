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
// P1-0：会话维度消息镜像 DAO（方案 A 双写点；读/审计/检索权威数据源）。
export * from './session-message-store.ts'
// P1-2：长期记忆检索（FTS5 索引维护 + retrieve 实现，IMemoryStore 检索扩展点数据面）。
export * from './longconv-fts.ts'
// P0-2：群聊历史摘要缓存 DAO（超窗历史 LLM 摘要的持久缓存）。
export * from './team-digest-store.ts'
export * from './meeting-store.ts'
export * from './audit-store.ts'
export * from './im-bridge-store.ts'
export * from './lead-intent-store.ts'
export * from './personal-task-store.ts'
// 群聊 FIFO 待办队列（2026-11-03 群聊 Router：忙时纯 @ 新需求入队，不抢跑）。
export * from './inbox-queue-store.ts'
// G1（2026-11-01）：常驻职责（Routine）DAO + 事件入队。
export * from './routine-store.ts'
// 2026-11-12：单聊「零模型本地应答」记录 DAO（问候类回执切页/刷新要能回显，见 dm-reply-store 文件头）。
export * from './dm-reply-store.ts'

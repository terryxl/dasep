/**
 * 统一长会话分层模型（P0-1 骨架）：类型 + 分层接口 + 默认配置 schema。
 * 供主程序任务对话 / 数字员工单聊 / 数字员工群聊三场景共用；
 * 扩展点见 interfaces.ts（retrieve = P1-1 检索、summarize = P0-2 摘要）。
 */
export * from './types.ts'
export * from './interfaces.ts'
export * from './config.ts'
export * from './memory-scope.ts'

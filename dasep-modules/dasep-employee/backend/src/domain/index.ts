/** 数字员工共享层（纯类型 + 纯函数；判定方向：能力插件/模块 backend 共同消费，不反转为 IO） */
export * from './types.ts'
export * from './capabilities.ts'
export * from './roster.ts'
export * from './mailbox.ts'
export * from './task-router.ts'
export * from './meeting-summary.ts'
export * from './quota.ts'
export * from './chat-router.ts'
export * from './configuredLlm.ts'
export * from './task-fault.ts'
export * from './employee-settings.ts'
// G1（2026-11-01）：常驻职责（Routine）契约。
export * from './routine.ts'

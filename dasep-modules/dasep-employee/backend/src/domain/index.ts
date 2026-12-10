/** 数字员工共享层（纯类型 + 纯函数；判定方向：能力插件/模块 backend 共同消费，不反转为 IO） */
export * from './types.ts'
export * from './capabilities.ts'
// 2026-11-26：协作/派活工具的能力白名单展示表（前后端共用真源，名字来自零依赖 collab-contract）。
export * from './collab-capabilities.ts'
// 2026-11-01：员工会话**自己的一整套**系统提示词（身份 / 三档权限 / 工具目录 / 技能 / 设置），
// 不再复用主程序任务对话的提示词（详见文件头）。
export * from './employee-prompt.ts'
export * from './roster.ts'
export * from './mailbox.ts'
export * from './task-router.ts'
export * from './meeting-summary.ts'
export * from './quota.ts'
export * from './chat-router.ts'
// 2026-11-03：群聊 Router 的 L0 判定链 + L1 输出解析（纯函数；执行副作用在 employee-rpc）。
export * from './team-router.ts'
// 2026-11-09：意图分类（greeting / createTeam / task / unknown）纯函数，群聊与单聊共用；零 ticket-core 依赖，
// 可安全进 barrel 供前端单聊直接复用（isAcknowledgement 已从 ticket-assessor 迁来此处）。
export * from './intent.ts'
// 2026-11-09：一句话建团队的 wire 契约（零依赖纯类型 + 常量）。只导出 contract.ts —— 同目录的
// validate/templates 依赖 node:fs 与权限矩阵，进桶会牵连前端 tsc。
export * from './team-provision/contract.ts'
// 群级提示词（2026-11-25）：合并语义纯函数。零依赖，DAO 与技能建团队共用同一份规则。
export * from './team-prompt.ts'
// 员工头像分配（2026-11-25）：批量建员工时按批分不同头像 id。零依赖，DAO 与单测共用。
export * from './employee-avatar.ts'
export * from './configuredLlm.ts'
export * from './task-fault.ts'
// 2026-12-08：群聊「这条真人消息是不是在回答上一条追问」的续轮判据（纯函数）。
// 「1 / 确认创建…」这类选项答复必须续给上面那位发言者，不能被当成寒暄零唤醒吞掉。
export * from './reply-continuation.ts'
// 2026-12-08：建单前的最后一道确定性闸——「1 / 收到 / 嗯」这类答复绝不能落成任务。
// 事故：管家把真人回的「1」原样拆成标题为 `1` 的任务派给员工（用户 16:44 截图）。
export * from './task-worthiness.ts'
export * from './employee-settings.ts'
// G1（2026-11-01）：常驻职责（Routine）契约。
export * from './routine.ts'
// ⚠️ T1 的 `ticket-policy.ts` **故意不在本桶导出**：它依赖 `ticket-core`（backend-only、
// 上游零改动文件，含 `findLast` 等较新 API 与未使用导入），而本文件同时被**前端**经
// `@domain` 引用 —— 一旦进桶，前端 `tsc` 就会去检查上游文件并报一堆无关错。
// 需要它的后端代码请直接 `from './domain/ticket-policy.ts'` 引入。

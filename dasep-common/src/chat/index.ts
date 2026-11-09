/** dasep 聊天引用编解码（纯函数：`#` 表单引用 + `<quote>` 引用块），与 UI 解耦。 */
export * from './quoteCodec.ts'
export * from './hash-menu.model.ts'
export * from './formRef.ts'
/** 执行中追加草稿：类型 + 纯 reducer（存储/订阅在 component 层）。 */
export * from './followupDraft.ts'
/** 群聊 Agent 状态标记（错误/停止/截断/压缩 → 聊天室文本行的编解码）。 */
export * from './agentStatus.ts'
/** 「复制元数据」里的本次模型请求摘要（provider/model/usage/耗时；后端落库 + 前端单聊同源解析）。 */
export * from './modelRequest.ts'

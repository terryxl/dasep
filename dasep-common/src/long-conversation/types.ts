/**
 * 统一长会话分层模型 · 纯类型（P0-1 骨架）。
 *
 * 定位：给「主程序任务对话 / 数字员工单聊 / 数字员工群聊」三个场景共用的
 * 长会话分层模型定义类型。本文件**只放纯类型**；分层接口见 interfaces.ts，
 * 默认配置 / 默认 schema / 逐字段清洗见 config.ts。零运行时依赖，浏览器安全。
 *
 * 分层口径（对齐《长会话》docs/dasep/long-conversation.zh.md · P0-1）：
 *   - 对话流水层 = DSH session 抽象（会话内容 / compaction / 摘要都在 DSH 侧既有机制，
 *     本模型只描述「会话是什么」，见 interfaces.ts#IDialogFlowPort）；
 *   - 记忆层      = 状态 md + 摘要 + 检索 的统一接口（实现方 = 各场景自持，见 IMemoryStore）；
 *   - 会话映射层  = 场景键 ↔ DSH sessionId（实现方 = dasep_employee_session / 主程序自建，
 *     见 ISessionMapStore）；
 *   - 消息存储层  = 消息读写统一接口（实现方 = dasep_chat_message / DSH jsonl，见 IMessageStore）。
 *
 * 场景取值对齐数字员工 `dasep_employee_session.chat_kind`（'chat' | 'test' | 'team' | 'task'，
 * 见 dasep-employee digital-employee-schema.ts）并新增 'main' = 主程序任务对话。
 */

/** 长会话场景：主程序任务对话 / 数字员工单聊 / 数字员工群聊（+ 任务会话）。 */
export type ConversationScenario = 'main' | 'chat' | 'team' | 'task'

/**
 * 会话映射主键（对齐 `dasep_employee_session` 的复合主键
 * (employee_id, chat_kind, session_key)：owner = employee_id 位、scenario = chat_kind 位、
 * contextKey = session_key 位；主程序没有映射表，自建时以 owner='main' 占位）。
 */
export interface SessionMapKey {
  readonly scenario: ConversationScenario
  /** 归属者：主程序 = 'main'；单聊 = employeeId；群聊 = teamId。 */
  readonly owner: string
  /** 上下文键：单聊主线 = ''；任务 = taskId；群聊 = teamId。 */
  readonly contextKey: string
}

/** 一条 DSH 会话的定位信息（对话流水层的最小单元）。 */
export interface DialogSessionRef {
  /** DSH sessionId（真源 = DSH 侧 jsonl）。 */
  readonly sessionId: string
  /** 反查用：本会话对应的场景键（实现方保证唯一映射）。 */
  readonly mapKey: SessionMapKey
}

/** 消息（消息存储层统一形状；实现方可映射到 DSH jsonl / dasep_chat_message）。 */
export interface LongConversationMessage {
  readonly id: string
  readonly mapKey: SessionMapKey
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  readonly content: string
  readonly createdAt: string
  /** 任务关联（群聊落板用；无则缺省，对齐 dasep_chat_message.task_ids）。 */
  readonly taskIds?: readonly string[]
}

/**
 * 记忆作用域（对齐数字员工三作用域 md：SELF.md / TEAM.md / 群内成员 md，
 * 见 employee-state-store.ts#buildEmployeeStateSections；主程序暂无记忆层，用 'main' 单域预留）。
 */
export interface MemoryScope {
  /** 'self' = 员工个人（跨团队）；'team' = 团队级；'member' = 团队内该员工；'main' = 主程序。 */
  readonly level: 'self' | 'team' | 'member' | 'main'
  /** level='self' 时必填。 */
  readonly employeeId?: string
  /** level='team' / 'member' 时必填。 */
  readonly teamId?: string
}

/** 一条记忆（记忆层读写的最小单元；source 对齐既有蒸馏路径与 P0-2 摘要扩展点）。 */
export interface MemoryEntry {
  readonly scope: MemoryScope
  /** 段名：既有状态 md 的 `## 段标题`（如 `## 自动蒸馏`）；摘要落地后取摘要段名。 */
  readonly section: string
  readonly content: string
  /** distill = 每轮自动蒸馏；projection = 手动投影/注入；manual = 人工写入；summary = P0-2 历史摘要。 */
  readonly source: 'distill' | 'projection' | 'manual' | 'summary'
  readonly updatedAt: string
}

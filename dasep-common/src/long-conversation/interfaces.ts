/**
 * 统一长会话分层模型 · 分层接口（P0-1 骨架，纯契约；实现方 = 各场景仓库）。
 *
 * 设计口径（对齐《长会话》docs/dasep/long-conversation.zh.md · P0-1）：
 *   - 对话流水层 = DSH session 抽象：会话内容 / compaction / 摘要都发生在 DSH 侧（既有机制，
 *     绝不改 vendor），本接口只描述「打开 / 定位 / 压缩 / 销毁」的边界，实现方把 DSH RPC 包一层；
 *   - 记忆层 = 状态 md + 摘要 + 检索的统一接口：读 / 写 / 注入 + 两个**扩展点**
 *     （retrieve = P1-1 检索，summarize = P0-2 摘要）——本步只声明签名与语义，不接线；
 *   - 会话映射层 = 场景键 ↔ DSH sessionId：实现方 = dasep_employee_session（员工）/ 主程序自建；
 *   - 消息存储层 = 消息读写：实现方 = dasep_chat_message（群聊）/ DSH jsonl（单聊 / 主程序）。
 *
 * 本步（P0-1）只落接口，三场景不实现不接线；实现方接入属 P0-2（摘要）/ P0-3（映射收口）
 * 与 P1-1（检索）的范畴。
 */

import type {
  DialogSessionRef,
  LongConversationMessage,
  MemoryEntry,
  MemoryScope,
  SessionMapKey,
} from './types.ts'

/**
 * 对话流水层（DSH session 抽象）。
 *
 * 现状对应物：主程序 Chat.tsx 的 useChatSession / createNewSession；员工
 * employee-session-service.ts 的 openChatImpl(employeeId, kind, key)。
 */
export interface IDialogFlowPort {
  /** 打开（不存在则创建）一条场景会话；实现方返回 DSH sessionId 并登记映射。 */
  open(mapKey: SessionMapKey): Promise<DialogSessionRef>
  /** 续聊已有 DSH 会话（恢复上下文；失败由实现方决定是否重建）。 */
  resume(sessionId: string): Promise<DialogSessionRef>
  /** 触发一次压缩（委托 DSH compaction 既有机制；阈值取配置 dialog.slidingWindow）。 */
  compact(sessionId: string): Promise<void>
  /** 销毁会话（实现方负责 DSH 侧清理 + 映射摘除；现状由 DSH 侧 interrupted 兜底）。 */
  destroy(sessionId: string): Promise<void>
}

/**
 * 记忆层（状态 md + 摘要 + 检索 的统一接口）。
 *
 * 现状对应物：employee-state-store.ts（SELF / TEAM / 成员 md 读写与注入）、
 * employee-memory-distill.ts（每轮自动蒸馏）。主程序暂无实现。
 *
 * 扩展点：
 *   - retrieve —— P1-1 检索（向量 / 关键词召回；是否引入向量库由未决问题 5 决定，
 *     本步只留签名，接口形状已按「召回 topK 条」设计，keyword 实现也可直接复用）；
 *   - summarize —— P0-2 历史摘要（实现方既可复用 dasep 既有 distill 机制，
 *     也可走 DSH compaction 的摘要产物；本步只留签名）。
 */
export interface IMemoryStore {
  /** 读某作用域的全部记忆（现状 = 整份 md 分段）。 */
  read(scope: MemoryScope): Promise<MemoryEntry[]>
  /** 写一条记忆（追加或覆盖同 scope+section；实现方负责落盘）。 */
  write(entry: MemoryEntry): Promise<void>
  /**
   * 注入 = 把该作用域记忆拼成可放进系统提示的文本。
   * 现状 = 全量 + 字符预算截断（STATE_SECTION_CHAR_BUDGET=4000，fail-open 沿用）；
   * P1-1 落地后本方法内部改用 retrieve 的 top-k 结果（预算语义不变）。
   */
  inject(scope: MemoryScope, budgetChars: number): Promise<string>
  /** ★ P1-1 扩展点：语义 / 关键词检索，按相关度返回 topK 条。 */
  retrieve(query: string, scope: MemoryScope, topK: number): Promise<MemoryEntry[]>
  /** ★ P0-2 扩展点：把一段消息历史蒸馏成记忆（返回新写入的条目）。 */
  summarize(scope: MemoryScope, messageIds: readonly string[]): Promise<MemoryEntry[]>
}

/**
 * 会话映射层（场景键 ↔ DSH sessionId）。
 *
 * 现状对应物：`dasep_employee_session`（PK=(employee_id, chat_kind, session_key)、
 * session_id UNIQUE，见 dasep-employee digital-employee-schema.ts）——
 * 员工三场景（chat / team / task）继续以它作映射权威（功能清单「存储双轨决策」的
 * 既定方向：该表继续作员工↔DSH 映射权威）。主程序暂无映射表，属 P0-3 收口范畴。
 */
export interface ISessionMapStore {
  /** 取场景键对应的 DSH 会话；不存在则创建（实现方写映射并回读，保持单真源）。 */
  resolve(mapKey: SessionMapKey): Promise<DialogSessionRef>
  /** 按 DSH sessionId 反查场景键（对齐 session_id UNIQUE 反查；未登记返回 null）。 */
  lookup(sessionId: string): Promise<SessionMapKey | null>
  /** 摘除映射（销毁会话前的最后一步；幂等）。 */
  remove(mapKey: SessionMapKey): Promise<void>
}

/**
 * 消息存储层（消息读写统一接口）。
 *
 * 现状对应物：群聊 dasep_chat_message（chat-store.ts，before/after 游标分页、不双写 DSH）；
 * 单聊 / 主程序 = DSH session jsonl（由 DSH follow + page 游标读，本接口对应 read 侧）。
 * 「SQLite 为消息权威 vs 双写对齐」的存储双轨决策见功能清单未决问题 1，本步不落地。
 */
export interface IMessageStore {
  append(message: LongConversationMessage): Promise<void>
  /** 游标分页（对齐 dasep_chat_message 的 before / after 游标；limit 由调用方给）。 */
  listByCursor(
    mapKey: SessionMapKey,
    cursor: { beforeId?: string; afterId?: string; limit: number },
  ): Promise<LongConversationMessage[]>
  /** 按消息 id 区间删除（群聊删消息 / 压缩替换旧区间时用）；返回实际删除条数。 */
  removeRange(mapKey: SessionMapKey, fromId: string, toId: string): Promise<number>
}

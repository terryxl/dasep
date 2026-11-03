/**
 * 员工侧长会话存储实现（P1-0，存储选型方案 A 员工侧先行）——
 * `IMessageStore` / `ISessionMapStore` 的真实实现（dasep-common/long-conversation/interfaces.ts）。
 *
 * 方案 A 口径：
 *   - SQLite 为消息读/审计/检索权威；写入双写（DSH JSONL 保持 DSH 会话内部实现，
 *     双写点 = 员工会话链路 DSH 受理成功之后，fail-open 不阻断）；
 *   - 群聊聊天室消息以 `dasep_chat_message` 为权威（S11，不双写 DSH）→ 读侧收口，
 *     append 不走本层（既有 teamChatSend → chatStore.send 链路不变）；
 *   - 会话维度（单聊 chat / 任务 task / 群维度 team 子会话）镜像于 `dasep_session_message`；
 *   - mapKey 约定（对齐 types.ts）：群聊聊天室 = { scenario:'team', owner:teamId, contextKey:teamId }
 *     （owner === contextKey）；员工会话 = { owner:employeeId, contextKey:'' | taskId | teamId }。
 *     主程序场景（'main'）属阶段 2，本实现抛错（不静默错写）。
 */
import type { IMessageStore, ISessionMapStore, DialogSessionRef, LongConversationMessage, SessionMapKey } from '@dasep-ai/common/long-conversation'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { IEmployeeSessionStore, IChatMessageStore } from './domain/index.ts'
import type { SessionMessageStore } from './db/session-message-store.ts'

const log = () => getDefaultLogger('dasep-employee.longconv')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/long-conversation-store.ts' }

/** EmployeeSession（chat_kind 'test' 无对应 ConversationScenario）→ 映射为 'chat'（文档标注）。 */
function toScenario(chatKind: string): SessionMapKey['scenario'] {
  if (chatKind === 'task') return 'task'
  if (chatKind === 'team') return 'team'
  return 'chat'
}

/** EmployeeSession → SessionMapKey（employee_id→owner、chat_kind→scenario、session_key→contextKey）。 */
function sessionToMapKey(empId: string, chatKind: string, sessionKey: string): SessionMapKey {
  return { scenario: toScenario(chatKind), owner: empId, contextKey: sessionKey }
}

/** 群聊聊天室判定（owner === contextKey 且 scenario==='team'；员工 team 会话 owner 是 employeeId ≠ teamId）。 */
function isTeamChatroom(mapKey: SessionMapKey): boolean {
  return mapKey.scenario === 'team' && mapKey.owner === mapKey.contextKey && mapKey.owner !== ''
}

/** 主程序场景（阶段 2 未落地）判定。 */
function isMainScenario(mapKey: SessionMapKey): boolean {
  return mapKey.scenario === 'main' || mapKey.owner === 'main'
}

/** ConversationScenario → EmployeeChatKind（'main' 已在上层拦截，不会到达）。 */
function toEmployeeChatKind(scenario: SessionMapKey['scenario']): 'chat' | 'test' | 'team' | 'task' {
  if (scenario === 'task') return 'task'
  if (scenario === 'team') return 'team'
  return 'chat'
}

function chatToLongMessage(m: { id: string; content: string; createdAt: number; senderKind: string }, mapKey: SessionMapKey): LongConversationMessage {
  return {
    id: m.id,
    mapKey,
    role: m.senderKind === 'employee' ? 'assistant' : 'user',
    content: m.content,
    createdAt: new Date(m.createdAt).toISOString(),
  }
}

export interface EmployeeMessageStoreDeps {
  /** 群聊聊天室 DAO（dasep_chat_message 权威，读侧收口）。 */
  chat: IChatMessageStore
  /** 会话维度消息镜像 DAO（dasep_session_message）。 */
  sessionMessages: SessionMessageStore
  /** 会话映射 DAO（dasep_employee_session：getActive / getBySession）。 */
  sessions: IEmployeeSessionStore
}

/**
 * 员工 `IMessageStore` 实现：群聊聊天室读 = chat-store 收口；会话维度 = 新表镜像。
 * append 仅服务会话维度双写点；'main' 与群聊聊天室走既有链路（抛错说明，不重复写）。
 */
export function createEmployeeMessageStore(deps: EmployeeMessageStoreDeps): IMessageStore {
  async function resolveSessionId(mapKey: SessionMapKey): Promise<string | undefined> {
    const row = await deps.sessions.getActive(mapKey.owner, toEmployeeChatKind(mapKey.scenario), mapKey.contextKey)
    return row === undefined ? undefined : row.sessionId
  }

  return {
    async append(message) {
      if (isMainScenario(message.mapKey)) {
        throw new Error('[dasep-storage] IMessageStore.append：主程序场景属阶段 2，尚未落地（员工侧先行）')
      }
      if (isTeamChatroom(message.mapKey)) {
        throw new Error('[dasep-storage] IMessageStore.append：群聊聊天室消息走 chatStore.send（S11 权威），不经本层')
      }
      const sessionId = await resolveSessionId(message.mapKey)
      if (sessionId === undefined) {
        // 会话未登记（无 DSH 会话）：镜像无从谈起 —— 记 info 幂等跳过（调用方应先建立会话）。
        log().info('IMessageStore.append 跳过：会话未登记', { ...WHERE, fields: { mapKey: JSON.stringify(message.mapKey) } })
        return
      }
      const content = typeof message.content === 'string' ? message.content.trim() : ''
      if (content === '') return
      await deps.sessionMessages.append({
        sessionId,
        role: message.role,
        content,
        sender: null,
      })
    },

    async listByCursor(mapKey, cursor) {
      if (isTeamChatroom(mapKey)) {
        const rows = await deps.chat.listByTeam(mapKey.owner, {
          before: cursor.beforeId,
          after: cursor.afterId,
          limit: cursor.limit,
        })
        return rows.map((m) => chatToLongMessage(m, mapKey))
      }
      const sessionId = await resolveSessionId(mapKey)
      if (sessionId === undefined) return []
      const rows = await deps.sessionMessages.listBySession(sessionId, {
        before: cursor.beforeId,
        after: cursor.afterId,
        limit: cursor.limit,
      })
      return rows.map((m) => ({
        id: m.id,
        mapKey,
        role: m.role,
        content: m.content,
        createdAt: new Date(m.createdAt).toISOString(),
      }))
    },

    async removeRange(mapKey, fromId, toId) {
      if (isTeamChatroom(mapKey)) {
        // 群聊区间删除 = 游标枚举区间 id → removeMany（多选删除同语义；上限保护防失控）。
        if (fromId === '' || toId === '') return 0
        const ids: string[] = []
        let cursor: string | undefined = fromId
        for (let i = 0; i < 20 && cursor !== undefined; i++) {
          const page = await deps.chat.listByTeam(mapKey.owner, { after: cursor, limit: 200 })
          if (page.length === 0) break
          for (const m of page) {
            ids.push(m.id)
            if (m.id === toId) { cursor = undefined; break }
          }
          if (cursor !== undefined) cursor = page[page.length - 1]!.id
        }
        if (fromId === toId) ids.push(fromId)
        return deps.chat.removeMany(mapKey.owner, ids)
      }
      const sessionId = await resolveSessionId(mapKey)
      if (sessionId === undefined) return 0
      const fromSeq = await deps.sessionMessages.seqOf(sessionId, fromId)
      const toSeq = await deps.sessionMessages.seqOf(sessionId, toId)
      if (fromSeq === undefined && toSeq === undefined) return 0
      if (fromSeq === undefined || toSeq === undefined) {
        // 单点游标：只删存在的那个（区间另一头可能已被 compaction 清理）
        const single = fromSeq ?? toSeq
        return deps.sessionMessages.removeRange(sessionId, single!, single!)
      }
      return deps.sessionMessages.removeRange(sessionId, fromSeq, toSeq)
    },
  }
}

export interface EmployeeSessionMapStoreDeps {
  /** 会话映射 DAO（getActive / getBySession / close）。 */
  sessions: IEmployeeSessionStore
  /** 会话维度消息镜像 DAO（映射摘除联动清理）。 */
  sessionMessages: SessionMessageStore
  /** 未登记会话的打开入口（既有链路：openChat / openTaskChat；team 维度经 sendTeamChat 建立）。 */
  open: (mapKey: SessionMapKey) => Promise<DialogSessionRef>
}

/**
 * 员工 `ISessionMapStore` 实现：包装 `dasep_employee_session`。
 * resolve 优先复用 active 映射；未登记才走 open（幂等语义同 openChatImpl）。
 * 群聊聊天室无 DSH 会话（S11）→ resolve 抛错；lookup 把 chat_kind 'test' 归一为 'chat'。
 */
export function createEmployeeSessionMapStore(deps: EmployeeSessionMapStoreDeps): ISessionMapStore {
  return {
    async resolve(mapKey) {
      if (isMainScenario(mapKey)) {
        throw new Error('[dasep-storage] ISessionMapStore.resolve：主程序场景属阶段 2，尚未落地')
      }
      if (isTeamChatroom(mapKey)) {
        throw new Error('[dasep-storage] ISessionMapStore.resolve：群聊聊天室无 DSH 会话（S11 不双写 DSH）')
      }
      const existing = await deps.sessions.getActive(mapKey.owner, toEmployeeChatKind(mapKey.scenario), mapKey.contextKey)
      if (existing !== undefined) return { sessionId: existing.sessionId, mapKey }
      // 未登记 → 走既有打开链路（openChat / openTaskChat 幂等建会话 + 记映射）
      return deps.open(mapKey)
    },

    async lookup(sessionId) {
      const row = await deps.sessions.getBySession(sessionId)
      if (row === undefined) return null
      return sessionToMapKey(row.employeeId, row.chatKind, row.sessionKey)
    },

    async remove(mapKey) {
      if (isMainScenario(mapKey)) return
      const existing = await deps.sessions.getActive(mapKey.owner, toEmployeeChatKind(mapKey.scenario), mapKey.contextKey)
      if (existing === undefined) return
      try {
        await deps.sessions.close(mapKey.owner, toEmployeeChatKind(mapKey.scenario), mapKey.contextKey)
      } catch (err) {
        log().warn('ISessionMapStore.remove：关闭映射失败（继续清理消息）', { ...WHERE, fields: { mapKey: JSON.stringify(mapKey), error: String(err) } })
      }
      // 删改联动：映射摘除 → 清该会话镜像消息（幂等；失败不阻断摘除）
      await deps.sessionMessages.removeBySession(existing.sessionId).catch((err: unknown) => {
        logCatch(log(), { ...WHERE, fn: 'remove' }, err, { sessionId: existing.sessionId })
      })
    },
  }
}

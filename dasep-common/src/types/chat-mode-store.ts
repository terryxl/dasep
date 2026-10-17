/**
 * 进程内「会话模式」共享 store（仅聊天 / 任务）。
 *
 * 与 {@link ./sandbox-mode-store.ts} 同一套路、同一个原因：模式存在 `dasep_session_meta` 表里，
 * 但真正要用它做判断的两处都在 **DSH 进程**里、拿不到渲染进程的 React state：
 *
 *   - `dasep-auto-tool-profile`（`agent/pre-step` + `system-prompt/assemble`）：仅聊天 → 工具清单清空；
 *   - `dasep-skill-guard`（`tools/pre-execute`）：仅聊天 → 一律 deny，**连审批都不问**。
 *
 * 于是：前端进会话时调 `sessionMeta/get`（读库顺带喂本 store）、切模式时调
 * `sessionMeta/setChatMode`（落库 + 喂本 store）→ 上面两处同进程直接读内存。
 *
 * 键是 **DSH 会话 id**（`session-xxx`，与 `dasep_session_meta.session_id` 同值）。
 * 未登记的会话按 {@link DEFAULT_SESSION_CHAT_MODE}（任务模式）——保守：宁可给工具，
 * 也不要让用户在不知情的情况下「问什么都不会干活」。
 *
 * 单机进程内单例；不落盘（落盘的是 DB 那一列）。
 */

/** 会话模式：`chat` = 仅聊天（零工具）/ `task` = 任务模式（正常工具 + 授权）。 */
export type SessionChatMode = 'chat' | 'task'

/** 缺省模式（新会话 / 未登记）。 */
export const DEFAULT_SESSION_CHAT_MODE: SessionChatMode = 'task'

/** 合法取值（用于 RPC 入参校验，别让脏值静默变成某个档）。 */
export const SESSION_CHAT_MODES: readonly SessionChatMode[] = ['chat', 'task']

/**
 * 仅聊天模式下拒绝工具调用的**统一话术**。
 *
 * 两处拦截共用（`dasep-auto-tool-profile` 的 pre-execute 兜底、`dasep-skill-guard` 的矩阵闸门），
 * 文案只此一份 —— 否则同一件事两处各写一句，改一处忘一处就会让模型收到矛盾指令。
 */
export const CHAT_MODE_DENY_REASON =
  '当前会话是「仅聊天」模式：不调用任何工具、不读写文件、不执行命令。请直接用自然语言回答用户。'

/**
 * 归一化：**容忍一切脏值** —— undefined / null / '' / ' CHAT ' / 'Chat' / 手改库写错的词，
 * 全部归到安全默认（任务模式）。只有精确等于 'chat'（去空白、不区分大小写）才认「仅聊天」：
 * 方向判错的代价不对称 —— 误判成任务最多多带工具，误判成仅聊天会让用户「什么都干不了」。
 */
export function normalizeChatMode(raw: unknown): SessionChatMode {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return v === 'chat' ? 'chat' : DEFAULT_SESSION_CHAT_MODE
}

/** sessionId → 模式（进程内）。 */
const modes = new Map<string, SessionChatMode>()

/** 写入某会话的模式（同值幂等）。 */
export function setSessionChatMode(sessionId: string, mode: SessionChatMode): void {
  if (sessionId === '') return
  if (mode === DEFAULT_SESSION_CHAT_MODE) {
    // 默认档不占位：查不到即默认，删掉可避免 Map 随会话无界增长。
    modes.delete(sessionId)
    return
  }
  modes.set(sessionId, mode)
}

/** 读某会话的模式（未登记 → 默认「任务模式」）。 */
export function getSessionChatMode(sessionId: string | undefined): SessionChatMode {
  if (typeof sessionId !== 'string' || sessionId === '') return DEFAULT_SESSION_CHAT_MODE
  return modes.get(sessionId) ?? DEFAULT_SESSION_CHAT_MODE
}

/** 会话被删除 / 归档时清掉登记（避免 Map 残留）。 */
export function forgetSessionChatMode(sessionId: string): void {
  modes.delete(sessionId)
}

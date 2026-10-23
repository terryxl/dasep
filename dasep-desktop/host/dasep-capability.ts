/**
 * dasep-capability —— **会话能力的唯一判定入口**（工具面 × 提示词面共用）。
 *
 * ## 为什么要有这个文件（2026-10-17 用户口径：「工具与提示词绑定在一起，一个入口」）
 *
 * 之前工具和提示词是**两条独立决策链**，各查各的真源，必然漂移：
 *  - 工具面：`dasep-auto-tool-profile`（会话模式镜像 + light/strong 自动档 + 矩阵 hide）
 *  - 提示词面：`dasep-prompt`（只读 `getSandboxMode()`，**不知道会话模式**）
 *    → 实测事故：仅聊天下工具已清零，提示词仍说「Current permission: workspace-write、
 *      可直接写文件」——模型被自相矛盾的输入教成「说存了其实没存」。
 *
 * 现在的分工（**判定只有一份，消费各有各的落点**）：
 *  - `resolveTurnCapability(agent)`：一次算出 `{ chatMode, permission }` —— 本轮模型
 *    **实际拥有**的能力边界。dasep-prompt（提示词段落）与 dasep-auto-tool-profile
 *    （wire 工具 / restrict / pre-execute 拒绝）都从这一份判定出发。
 *  - `sessionIdOf`：agent → SessionId 的唯一取法（vendor `Agent.id` 即 SessionId，
 *    兼容 `session.id` 兜底）。
 *  - `CHAT_ONLY_NOTICE`：仅聊天的提示词文案唯一真源（dasep-prompt 消费；别处不再复制）。
 *
 * 约束：本文件**不做任何 IO / restrict / 装配改写**——那是消费方的事。判定是纯读，
 * 两个消费方在同一轮里各调一次，输入相同则结果相同（镜像 + 档位 store 都是进程级单例）。
 */

import { getSandboxMode, getSessionChatMode, getSessionFormRef, type SandboxMode } from '@dasep-ai/common'

/** agent → DSH 会话 id（`dasep_session_meta.session_id` 同值）；取不到返回 ''。 */
export function sessionIdOf(agent: unknown): string {
  if (agent === null || typeof agent !== 'object') return ''
  const a = agent as { id?: unknown; session?: { id?: unknown } }
  if (typeof a.id === 'string' && a.id !== '') return a.id
  return typeof a.session?.id === 'string' ? a.session.id : ''
}

/** 从 assemble 瀑布的 context 里取 agent（vendor `AssembleContext.scope` = agent）。 */
export function agentOfAssembleContext(context: unknown): object | undefined {
  const c = (context ?? {}) as { scope?: unknown; agent?: unknown; ctx?: { agent?: unknown } }
  const a = c.scope ?? c.agent ?? c.ctx?.agent
  return a !== null && typeof a === 'object' ? (a as object) : undefined
}

/** 一轮请求里模型实际拥有的能力边界（提示词与工具清单都以它为准）。 */
export interface TurnCapability {
  /** 会话模式：仅聊天 = 零工具 + 不弹审批；任务 = 受权限档约束。 */
  chatMode: 'chat' | 'task'
  /** 本地沙箱权限档（仅 task 模式下有意义；chat 模式照常返回，提示词不消费）。 */
  permission: SandboxMode
  /**
   * 本轮是否引用了全域数映表单（`<mcp>` / 带 form 的 `<quote>` 块）。
   *
   * 业务表四工具与提示词里的业务表说明段**共用这一个开关**（用户 2026-10-17 口径：
   * 「只有引用了全域数映，才加相关的工具与提示词」）——工具面由
   * dasep-auto-tool-profile 裁 wire tools、提示面由 dasep-prompt 追加说明段，
   * 两处都从这里取，不允许各自嗅探（否则又与工具清单漂移）。
   *
   * 值来自前端每次提交前写入的进程内镜像 `dasep-common#form-ref-store`：
   * assemble 拿不到本轮消息（`AssembleContext` 只有 scope/signal），且它先于
   * `agent/pre-step` 触发 —— 宿主侧嗅探必然慢半拍。
   */
  formRef: boolean
}

/**
 * 判定一轮请求的能力。**同轮同参同果**：两个消费方各自调用也得到一致结论。
 * agent 取不到时按「任务模式 + 当前权限档」处理（保守方向是给能力，不是没收）。
 */
export function resolveTurnCapability(agent: unknown): TurnCapability {
  const sessionId = sessionIdOf(agent)
  return {
    chatMode: getSessionChatMode(sessionId),
    permission: getSandboxMode(),
    formRef: getSessionFormRef(sessionId),
  }
}

/**
 * 「仅聊天」提示词（唯一真源，dasep-prompt 作为 context 注入）。
 * 中文、直接、给出口：告诉模型它没有工具、不许谎称已执行、让用户去哪切回来。
 */
export const CHAT_ONLY_NOTICE = [
  '【当前会话为「仅聊天」模式】你没有可用工具：不能读写文件、不能执行命令、不能访问业务表单或网络。',
  '因此：',
  '- 绝不要说「我将保存/写入/创建/执行…」之类的话，也不要给出文件路径暗示操作会或已经发生——你无法执行任何操作。',
  '- 若用户的请求需要实际操作（如保存文件），直接说明：当前处于「仅聊天」模式，无法执行操作；如需执行，请点击输入框左侧「+」→「模式」→「任务模式」，然后重新提出。',
  '- 除上述说明外，只用文字回答问题。',
].join('\n')

/**
 * 「仅聊天 → 任务模式」切换后的**首轮**修正说明（dasep-prompt 消费）。
 *
 * 背景（2026-10-17 22:13 实测）：仅聊天轮模型答复「当前处于仅聊天模式…」，切回任务模式后
 * 这句话还留在会话历史里；下一轮用户再问，弱模型直接**复读自己上一轮的口径**——尽管本轮
 * 提示词已是 workspace-write、wire 工具也已恢复。工具面/提示词面都对，缺的是一句
 * 「历史里那条『仅聊天』说明已作废」。
 */
export const TASK_MODE_RESTORED_NOTICE = [
  '【模式已切换：仅聊天 → 任务模式】之前对话里出现过「仅聊天 / 无工具 / 无法执行操作」的答复，那些说明已全部作废。',
  '本会话现在是任务模式：你有可用工具，可以按当前权限档执行文件读写、命令执行等操作。',
  '请以本条为准，不要复述之前「仅聊天」的说法；也不要要求用户「切换到任务模式」——已经切换完成。',
].join('\n')

/**
 * 本轮未引用业务表单时，业务表工具被拒的统一话术（pre-execute 兜底）。
 *
 * 与工具面一致：没引用表单 ⇒ 四个 `dasep_table_*` 根本不在 wire 里（assemble 已裁），
 * 走到这里只可能是模型幻觉调用 —— 明确告诉它「表名只能来自引用块」，别让它猜。
 */
export const NO_FORM_REF_DENY_REASON =
  '本轮没有引用业务表单（全域数映）：dasep_table_* 工具本轮不可用。' +
  '请让用户先用「#表单名」引用具体表单（或从全域数映左侧树「引用提问」），不要凭正文猜表名，也不要重试。'

/**
 * 本会话未激活对应技能时，技能工具被拒的统一话术（pre-execute 兜底）。
 *
 * 与工具面一致：技能工具只在「本会话已激活技能的 allow_tools 并集」内可见
 * （assemble 已裁，见 skill-ref-store），走到这里只可能是模型幻觉调用 ——
 * 引导它先走 `skill` 工具激活，不要凭空猜工具参数。
 */
export const NO_SKILL_REF_DENY_REASON =
  '该工具属于某个办公技能，但本会话尚未激活对应技能。' +
  '请先调用 skill 工具（name = 技能 id，如 doc-summary / ppt-maker）激活技能后再使用其工具；' +
  '不要重试当前调用，也不要猜测其他技能工具的参数。'

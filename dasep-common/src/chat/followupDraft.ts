/**
 * followupDraft —— 执行中追加用户问题的「待发草稿」纯逻辑与类型（零 runtime 依赖）。
 *
 * ## 场景
 *
 * agent 正在执行（working / streaming）时，用户在输入框继续输入追加问题。追加消息
 * **不直接发送**，而是先以「待发草稿」条目附着在输入框上方（UI 形态与「引用回复」条
 * 一致），由用户点「发送」确认后，再排队发送（DSH `session/prompt` mode:'queue'，
 * 落 agent.inbox.next-turn，当前回合结束后自动进入下一轮处理）。
 *
 * ## 分层
 *
 * 本模块只承载**类型 + 纯函数（reducer）**：
 *  - 按聊天窗口分桶的进程内存储与 React 订阅 → `@dasep-ai/component`
 *    `chat-view/store/followupDraftStore.ts`（调用本模块的 reducer，不做业务判断）；
 *  - 入队 / 发送 / 编辑 / 关闭的交互编排 → `dasep-desktop/src/pages/Chat.tsx`
 *    （发送复用 `useChatSession.submit`，与正常发送同链路，天然兼容附件 / 表单 / 引用编码）。
 *
 * 与 DSH wire 契约对齐：发送仍走既有 `DshPromptRequest.mode: 'queue'`，**无需新增 RPC**。
 */

/** 一条待发追加草稿。 */
export interface FollowupDraft {
  /** 客户端铸造的稳定标识（reducer 定位用）。 */
  readonly id: string
  /**
   * 已编码的待发送文本 —— 与直接发送时完全一致：`#表单` / `<quote>` / `@文件`
   * 等标记在**入队前**完成编码，发送时原样交给 `submit`，不会二次编码。
   */
  readonly text: string
  /** 入队时间戳（毫秒）。 */
  readonly at: number
  /** draft=待确认；sending=已点发送、等待 submit 受理回执；error=发送失败（保留待重试）。 */
  readonly status: 'draft' | 'sending' | 'error'
  /** status === 'error' 时的原因（仅展示用）。 */
  readonly error?: string
}

/** 单条草稿可施加的动作（reducer 语义，纯函数消费）。 */
export type FollowupDraftAction =
  | { readonly kind: 'add'; readonly draft: FollowupDraft }
  | { readonly kind: 'update'; readonly id: string; readonly text: string }
  | { readonly kind: 'remove'; readonly id: string }
  | { readonly kind: 'mark-sending'; readonly id: string }
  | { readonly kind: 'settle'; readonly id: string; readonly ok: boolean; readonly error?: string }

/** 单窗口追加草稿队列上限（纯防御；一条草稿很轻）。 */
export const MAX_FOLLOWUP_DRAFTS = 20

/**
 * 追加草稿队列的纯 reducer：不可变更新、无副作用。
 *
 * 语义：
 *  - `add`：满队列或同文本已存在时不重复入队；
 *  - `update`：编辑落点（回填输入框编辑后重新入队时，先 remove 再 add 更直白，update 供行内编辑用）；
 *  - `remove`：关闭 / 取消；
 *  - `mark-sending`：点「发送」后置为发送中（防重复提交，UI 置灰）；
 *  - `settle`：受理成功 → 移除该条；失败 → 标记 error（保留，供用户重试或关闭）。
 */
export function followupDraftReducer(
  drafts: readonly FollowupDraft[],
  action: FollowupDraftAction,
): readonly FollowupDraft[] {
  switch (action.kind) {
    case 'add':
      if (drafts.length >= MAX_FOLLOWUP_DRAFTS) return drafts
      if (drafts.some((d) => d.text === action.draft.text)) return drafts
      return [...drafts, action.draft]
    case 'update':
      return drafts.map((d) =>
        d.id === action.id
          ? { ...d, text: action.text, status: 'draft' as const, error: undefined }
          : d,
      )
    case 'remove':
      return drafts.filter((d) => d.id !== action.id)
    case 'mark-sending':
      return drafts.map((d) => (d.id === action.id ? { ...d, status: 'sending' as const } : d))
    case 'settle':
      return action.ok
        ? drafts.filter((d) => d.id !== action.id)
        : drafts.map((d) =>
          d.id === action.id ? { ...d, status: 'error' as const, error: action.error } : d,
        )
  }
}

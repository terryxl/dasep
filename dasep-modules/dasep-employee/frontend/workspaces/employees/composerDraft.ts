/**
 * 数字员工（单聊 / 任务会话 / 群聊）的输入框草稿接入层（2026-11-12）。
 *
 * ## 背景
 *
 * 用户口径：页面切走再回来，输入框里**没发出去的内容 / 附件 / 引用回复**必须原样还在。
 * 主程序对话页（`dasep-desktop/src/pages/Chat.tsx`）已经做到了 —— 它的做法是把草稿放进
 * `@dasep-ai/component` 的 `composerDraft` store（模块作用域、按窗口分桶、进程内常驻），
 * 组件挂不挂载都读回同一份。数字员工这两页原来用的是组件内 `useState('')`，
 * 组件一卸载（切页面）草稿就随 state 一起销毁了。
 *
 * ## 这一层为什么存在
 *
 * 公共 store 与动作函数（`useComposerDraft` / `setDraftText` / `setDraftQuotes` /
 * `updateDraftQuotes` / `useChatAttachments`）**已经由 `@dasep-ai/component` 导出**，
 * 公共库本身不动。缺的只是「受控 setter」这一小段胶水，三处调用点写法完全一样，
 * 所以在模块里收成一份，避免各抄一遍。
 *
 * `setText` / `setQuotes` 语义与 `useState` 对齐（接受值或更新函数），
 * 从 `useState` 迁过来的调用点不需要改写法。
 *
 * ## 桶键约定（三页必须一致）
 *
 * composerDraft 是**文本 / 引用 / 附件同一个桶** —— 键不一致会把附件挂到另一个桶里
 * （表现为「切页回来 chip 在、正文没了」）。当前约定：
 *   - 单聊主线：`employee:<employeeId>`
 *   - 任务会话：`employee-task:<employeeId>:<taskId>`
 *   - 群聊：    `team:<teamId>`
 * 附件（`useChatAttachments`）必须传同一个键。
 */
import { useCallback } from 'react'
import {
  setDraftQuotes,
  setDraftText,
  updateDraftQuotes,
  useComposerDraft,
} from '@dasep-ai/component'
import type { QuoteRef } from '@dasep-ai/common'

/** 正文更新：字符串直接覆盖，函数式按当前值算（`setText((d) => d + '@名字 ')`）。 */
export type EmployeeDraftTextUpdater = string | ((cur: string) => string)

/** 引用条更新：数组直接覆盖，函数式按当前列表算。 */
export type EmployeeDraftQuotesUpdater =
  | readonly QuoteRef[]
  | ((cur: readonly QuoteRef[]) => readonly QuoteRef[])

export interface EmployeeComposerDraft {
  readonly text: string
  readonly quotes: readonly QuoteRef[]
  setText(next: EmployeeDraftTextUpdater): void
  setQuotes(next: EmployeeDraftQuotesUpdater): void
}

/**
 * 订阅某个草稿桶的正文与引用条，并给出 useState 形态的 setter。
 *
 * @param key 桶键（见文件头的三类约定）；与 `useChatAttachments` 必须同键。
 */
export function useEmployeeComposerDraft(key: string): EmployeeComposerDraft {
  const draft = useComposerDraft(key)
  // 函数式更新以当前快照为基：`draft.text` 由 useSyncExternalStore 订阅，
    // 每次 store 变更都会重渲染，事件回调里读到的就是最新值（与 useState 行为一致）。
  const { text } = draft
  const setText = useCallback(
    (next: EmployeeDraftTextUpdater): void => {
      setDraftText(key, typeof next === 'function' ? next(text) : next)
    },
    [key, text],
  )
  const setQuotes = useCallback(
    (next: EmployeeDraftQuotesUpdater): void => {
      if (typeof next === 'function') updateDraftQuotes(key, next)
      else setDraftQuotes(key, next)
    },
    [key],
  )
  return { text: draft.text, quotes: draft.quotes, setText, setQuotes }
}

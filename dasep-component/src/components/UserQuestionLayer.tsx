/**
 * UserQuestionLayer ——「模型中途问询」的通用接入层。
 *
 * ## 为什么要这一层
 *
 * 原先主聊天 / 数字员工单聊 / 群聊各自写了同一段样板：
 * `useUserQuestions()` → `pickUserQuestion(list, scopes)` → 拼 `QuestionOverlay` 的
 * `request/onAnswer/onSkip`。三份重复代码意味着「交互改一次、漏改两处」——例如
 * 2026-11-11 把「点选项 → 底部确认」改成「点选项直接回复」时，只有共用组件能一次覆盖。
 *
 * 现在页面只声明**自己关心哪些会话**（scopes），接入逻辑与提交通道全在这里：
 * - 轮询 / 快照：`store/userQuestionStore.ts`（全局单实例，三处同时挂载也只跑一条轮询）；
 * - 弹层 UI：`QuestionOverlay`（含越权审批条复用的那份）；
 * - 提交 / 跳过：`submitUserQuestion` / `skipUserQuestion`。
 *
 * ## 定位仍由调用方给
 *
 * 本组件不包 DOM 容器，直接渲染 `QuestionOverlay`。主聊天把它放在
 * `position:relative` 的 `composerWrap` 里；单聊 / 群聊把它作为 `Composer` 的
 * `overlay` 传进去 —— 两者都由 `placement` 与调用方容器决定，本层不假定位置。
 *
 * 无挂起问询时返回 `null`（调用方无需自己做 `pendingAsk === null` 判断）。
 */

import QuestionOverlay, { type QuestionOverlayProps } from './QuestionOverlay.tsx'
import {
    useUserQuestions,
    pickUserQuestion,
    submitUserQuestion,
    skipUserQuestion,
} from '../store/userQuestionStore.ts'

export interface UserQuestionLayerProps
    extends Omit<QuestionOverlayProps, 'request' | 'onAnswer' | 'onSkip' | 'submitting'> {
    /**
     * 归属 scope（会话 id / teamId / 'global'）：只有 sessionId 命中其中之一的挂起问询
     * 才在本页面弹出。顺序即优先级，空串 / null 会被忽略。
     * 单聊传 `[followSessionId, 'global']`，群聊传 `[teamId, ...运行中员工的 sessionId, 'global']`。
     */
    scopes: readonly (string | null | undefined)[]
}

export default function UserQuestionLayer({ scopes, ...overlay }: UserQuestionLayerProps) {
    const requests = useUserQuestions()
    // 列表通常 0~1 条，find 一次即可；scopes 常是行内字面量，用 useMemo 反而要处理引用漂移。
    const pending = pickUserQuestion(requests, scopes)
    if (pending === null) return null
    return (
        <QuestionOverlay
            {...overlay}
            request={pending}
            onAnswer={(answer) => submitUserQuestion(pending.id, answer, pending.sessionId)}
            onSkip={() => skipUserQuestion(pending.id, pending.sessionId)}
        />
    )
}

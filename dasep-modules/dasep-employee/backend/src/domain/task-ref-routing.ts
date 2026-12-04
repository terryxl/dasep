/** 历史任务引用的路由判据：只做结构化引用提取，不参与 @ 路由。 */
import type { QuoteInfo } from '@dasep-ai/common'

/**
 * 从引用块里取 task-ref 的 taskId（去重）。
 *
 * 2026-12-03 口径纠正：引用是**上下文材料**，不是「@ 执行者」。
 * 这里只负责把 id 交给上游补材料 / 落 taskIds；派给谁由正文的 @ / 裸称呼 / 管家主路径决定。
 */
export function taskRefsOf(quotes: readonly QuoteInfo[]): string[] {
    const ids: string[] = []
    for (const q of quotes) {
        if (q.data?.kind !== 'task-ref' || typeof q.data.taskId !== 'string') continue
        if (!ids.includes(q.data.taskId)) ids.push(q.data.taskId)
    }
    return ids
}

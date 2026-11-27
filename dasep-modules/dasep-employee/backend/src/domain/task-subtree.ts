/**
 * 任务板「主任务 + 子任务」的删除范围（2026-11-27）。
 *
 * 判据必须与前端 `TaskBoard.groupTasks` 保持一致，否则用户在任务板上看到的
 * 「展开父任务→一串子任务」和后端真正删掉的东西会对不上：
 * - `parentTaskId` 优先（汇总容器 / 协办子任务挂在原任务下）；
 * - 没有 parent 时沿 `blockedBy[0]` 串行链追溯（t2 依赖 t1、t3 依赖 t2 → 都算 t1 的子任务）；
 * - 链上成环、或父任务不在给定集合里 → 停止，不把它算作子任务（避免误删别人的任务）。
 *
 * 纯函数、零 IO：taskRemove 与 previewTask 共用同一份判定，保证「弹框说的」=「真删的」。
 */
import type { TeamTask } from './types.ts'

/** 判定所需的最小任务形状（完整 TeamTask 与预览用的精简行都满足）。 */
export interface TaskTreeNode {
    readonly id: string
    readonly parentTaskId: string | null
    readonly blockedBy: readonly string[]
}

export interface TaskSubtree<T extends TaskTreeNode> {
    readonly root: T | undefined
    /** 按输入顺序返回、已去重、不含 root 的后代任务。 */
    readonly descendants: readonly T[]
}

/**
 * 收集以 `rootId` 为根、在任务板上会被折叠到它名下的全部子任务。
 * 找不到 root 时返回空集合（调用方据此决定是否报错）。
 */
export function collectTaskSubtree<T extends TaskTreeNode>(
    tasks: readonly T[],
    rootId: string,
): TaskSubtree<T> {
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const root = byId.get(rootId)
    if (root === undefined) return { root: undefined, descendants: [] }

    const descendants: T[] = []
    for (const task of tasks) {
        if (task.id === rootId) continue
        const seen = new Set<string>([task.id])
        let cur: T = task
        for (;;) {
            const parentId = cur.parentTaskId ?? cur.blockedBy[0]
            if (parentId === undefined || parentId === null) break
            if (parentId === rootId) {
                descendants.push(task)
                break
            }
            if (seen.has(parentId)) break
            const parent = byId.get(parentId)
            if (parent === undefined) break
            seen.add(parentId)
            cur = parent
        }
    }
    return { root, descendants }
}

/**
 * 业务表数据版本号 —— 「数据变了，所有正在读表的地方重新拉一次」的信号。
 *
 * ## 为什么需要
 *
 * 浏览器 realm **没有**数据层：全域数映的表格页只能经 `table/query` RPC 取行
 * （DSH 进程里的 `queryTable`）。审批「通过」时，自动执行发生在那个进程里，
 * 浏览器这份 `rows` 状态不会自己变 —— 用户回到列表看到的还是旧数据。
 *
 * 故：执行成功 → {@link bumpTableData} → 订阅了 {@link useTableDataVersion} 的页面重拉。
 *
 * ## 为什么不复用 taskCenterStore 的通知
 *
 * 那个 store 的通知是「任务中心快照变了」，语义是任务列表；这里要表达的是
 * **业务数据变了**（将来「模型写成功」「外部系统推送」也会 bump）。两个事件的订阅者不同，
 * 合并会让任意一方变动都把另一方叫醒。
 */

import { useSyncExternalStore } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.table-data')

let version = 0
const listeners = new Set<() => void>()

/** 当前版本号（`useSyncExternalStore` 的快照函数）。 */
export function tableDataVersion(): number {
    return version
}

/** 数据已变更：+1 并通知所有订阅者。 */
export function bumpTableData(): void {
    version += 1
    log.debug('业务数据已变更', {
      op: 'bump',
      where: 'hooks/tableData.ts#bumpTableData',
      fields: { version },
    })
    for (const listener of listeners) listener()
}

/** 订阅变更（返回取消函数）。 */
export function subscribeTableData(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** React 侧订阅：版本号变化即重渲染（组件据此 `useEffect` 重拉数据）。 */
export function useTableDataVersion(): number {
    return useSyncExternalStore(subscribeTableData, tableDataVersion, tableDataVersion)
}

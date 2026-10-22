/**
 * 全域数映业务客户端（mock 占位）。
 *
 * mock 阶段数据全在本地 fixture（`../data/reflect-forms/*`），组件把 `fixture.rows`
 * 当首帧，并经 `tableQuery` 尝试向宿主取真实行 —— 取不到就保留本地行（fallback，
 * 见 ReflectFormView 的 useEffect）。这里先给一个返回空行的最小实现，保证 UI + mock
 * 完整搬进模块后能编译运行；真实 RPC 由「宿主 ↔ 模块」协议（稍后讨论）提供，
 * 届时替换本实现的 `tableQuery` 为真实调用即可，页面代码不动。
 */

export interface TableQueryResult {
  rows: readonly Readonly<Record<string, unknown>>[]
}

/** 业务表查询（mock：空结果，触发组件 fallback 到本地 fixture 行）。 */
export async function tableQueryMock(): Promise<TableQueryResult> {
  return { rows: [] }
}

/** 全域数映页面所需的宿主 RPC 面（当前仅业务表查询）。 */
export interface BusinessClient {
  tableQuery(table: string, opts?: { limit?: number }): Promise<TableQueryResult>
}

export function createRpcClient(): BusinessClient {
  return {
    tableQuery: tableQueryMock,
  }
}

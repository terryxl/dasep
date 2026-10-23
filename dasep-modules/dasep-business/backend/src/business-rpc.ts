/**
 * 企业业务模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-business` + 方法表 `<namespace>/<method>`（business/…）。经 dasep-core
 * 的 `registerModuleChannel` 挂到 `/api/dasep-business/*`；前端用 dasep-common 的
 * `createDshRpc().call('dasep-business/business/…', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），不放进 dasep-common——企业业务是独立模块。
 *
 * 方法：
 * - `business/systemList`：从判定真源（`data/business-catalog.ts#BUSINESS_CONNECTORS`）构建系统列表 DTO（mock 投影，待前端对齐）；
 * - `business/tableQuery`：`queryTable` 转发（前端表格页取数走这里，入参同 `dasep_table_list` 的查询部分）。
 */
import type { ModuleRpcMethods } from '@dasep-ai/core'
import { BUSINESS_CONNECTORS } from './data/business-catalog.ts'
import { TableQueryError, queryTable } from './table-query.ts'

/** 企业业务 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const BUSINESS_CHANNEL = 'dasep-business' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const BUSINESS_NS = 'business' as const

/** 方法常量（前端 `createDshRpc().call(\`${BUSINESS_CHANNEL}/${BUSINESS_NS}/…\`, …)` 同源）。 */
export const BUSINESS_METHODS = {
  systemList: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/systemList`,
  tableQuery: `${BUSINESS_CHANNEL}/${BUSINESS_NS}/tableQuery`,
} as const

/**
 * 系统列表 DTO（mock 投影，来自判定真源 BUSINESS_CONNECTORS；形状待前端消费对齐）。
 * 最少返回 [{ systemId, name, connectors: [...] }]；这里投影连接器实例 + 模块。
 */
function systemListDto(): unknown {
  return BUSINESS_CONNECTORS.map((c) => ({
    systemId: c.connectorId,
    systemCode: c.systemCode,
    name: c.displayPath,
    systemName: c.systemName,
    instanceName: c.instanceName,
    modules: (c.modules ?? []).map((m) => ({
      moduleId: m.moduleId,
      name: m.name,
      description: m.description,
    })),
    mock: true,
  }))
}

/** 组装企业业务方法表。 */
export function businessChannelMethods(): ModuleRpcMethods {
  return {
    // 系统列表（前端左树取数）
    'business/systemList': async () => ({ systems: systemListDto() }),

    // 表格页取数：转发 queryTable（入参同 dasep_table_list 的查询部分；返回 TableQueryResult）
    'business/tableQuery': async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const table = typeof a.table === 'string' ? a.table : ''
      try {
        return queryTable(table, {
          ...(Array.isArray(a.filter) ? { filter: a.filter as never } : {}),
          ...(a.orderBy !== undefined && a.orderBy !== null ? { orderBy: a.orderBy as never } : {}),
          ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
          ...(typeof a.offset === 'number' ? { offset: a.offset } : {}),
          ...(Array.isArray(a.fields) ? { fields: a.fields as readonly string[] } : {}),
        })
      } catch (error) {
        if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
        throw error
      }
    },
  }
}

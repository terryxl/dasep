/**
 * 全域数映业务客户端 —— 真实取数（P3）。
 *
 * 两条取数路径，页面不需要知道区别：
 *
 * | 场景 | 路径 |
 * |---|---|
 * | mock 目录（后端空目录兜底） | `tableQuery` → `dasep-business/business/tableQuery`（`queryTable` 转发） |
 * | 真实目录（已提交契约 + 已部署连接器） | `reflectQuery` → 按 `viewId` 找回契约 list op，真发一次 HTTP |
 *
 * ★ 都能返回 `{ rows }`，`ReflectFormView` 只在 rows 非空时覆盖首帧（不白屏）。
 * ★ `reflectQuery` 还会带 `deployed` / `error`：未部署时页面能给出「先去生成工具」的明确提示，
 *   而不是静默空表。
 */
import { createDshRpc } from '@dasep-ai/common'

export interface TableQueryResult {
  rows: readonly Readonly<Record<string, unknown>>[]
}

/** 真实目录取数结果（`deployed:false` = 该系统还没生成工具）。 */
export interface ReflectQueryResult extends TableQueryResult {
  deployed: boolean
  error?: string
}

/** 显示设置：一列（接口字段名 + 显示名）。 */
export interface ViewColumnDto {
  /** 接口里的字段名（如 `shift_name`） */
  field: string
  /** 列表上显示的名字（中文 / 用户改过的） */
  label: string
}

/** 显示设置首屏：现有列 + 可加入的字段（都来自契约本身）。 */
export interface ViewLayoutResult {
  viewId: string
  title: string
  columns: ViewColumnDto[]
  available: ViewColumnDto[]
  /** `dom-table`（页面表头）/ `api-response`（接口字段）/ `manual`（人改的）/ `none` */
  evidence: string
  /** 是否已在左树 / 全域数映里隐藏（契约 `x-dasep-view-hidden`） */
  hidden: boolean
  version: string
  contractPath: string
}

export interface BusinessClient {
  /** mock 目录的表格取数（`<connectorId>.<entity>` 坐标）。 */
  tableQuery(table: string, opts?: { limit?: number }): Promise<TableQueryResult>
  /** 真实目录取数（按 `viewId`；走已部署连接器的真实 HTTP）。 */
  reflectQuery(viewId: string, opts?: { limit?: number; page?: number; search?: string }): Promise<ReflectQueryResult>
  /** 读某张表单的显示设置（列顺序 / 列名）。 */
  viewLayoutGet(viewId: string): Promise<ViewLayoutResult>
  /** 列出该系统的全部表单（**含已隐藏的**）：左树不列隐藏项，设置页必须还能捞回来。 */
  viewLayoutList(systemId: string): Promise<{ views: ViewLayoutEntryDto[] }>
  /** 保存显示设置：写回契约（`x-i18n.display.list` / `fields`），旧版本进 history/。
   *  `opts.title` = 改这张表单的显示名；`opts.order` = 左菜单顺序（viewId 列表，按拖好的顺序）；
   *  `opts.hidden` = 在左树 / 全域数映里隐藏或恢复这张表单（写 `x-dasep-view-hidden`）。 */
  viewLayoutSave(
    viewId: string,
    columns: readonly ViewColumnDto[],
    opts?: { title?: string; order?: readonly string[]; hidden?: boolean },
  ): Promise<{ ok: boolean; version: string; title: string; hidden: boolean }>
}

/** 设置页左菜单一项。 */
export interface ViewLayoutEntryDto {
  viewId: string
  title: string
  hidden: boolean
}

const RPC = {
  tableQuery: 'dasep-business/business/tableQuery',
  reflectQuery: 'dasep-business/business/reflectQuery',
  viewLayoutGet: 'dasep-business/business/viewLayoutGet',
  viewLayoutList: 'dasep-business/business/viewLayoutList',
  viewLayoutSave: 'dasep-business/business/viewLayoutSave',
} as const

export function createRpcClient(): BusinessClient {
  return {
    tableQuery: async (table, opts) => {
      const res = await createDshRpc().call<{ rows?: unknown[] }>(RPC.tableQuery, {
        args: { table, ...(opts?.limit !== undefined ? { limit: opts.limit } : {}) },
      })
      const rows = Array.isArray(res?.rows) ? (res.rows as Record<string, unknown>[]) : []
      return { rows }
    },
    reflectQuery: async (viewId, opts) => {
      const res = await createDshRpc().call<{ deployed?: boolean; rows?: unknown[]; error?: string }>(
        RPC.reflectQuery,
        {
          args: {
            viewId,
            ...(opts?.limit !== undefined ? { size: opts.limit } : {}),
            ...(opts?.page !== undefined ? { page: opts.page } : {}),
            ...(opts?.search !== undefined && opts.search !== '' ? { search: opts.search } : {}),
          },
        },
      )
      const rows = Array.isArray(res?.rows) ? (res.rows as Record<string, unknown>[]) : []
      return {
        deployed: res?.deployed === true,
        rows,
        ...(typeof res?.error === 'string' && res.error !== '' ? { error: res.error } : {}),
      }
    },
    viewLayoutGet: async (viewId) => {
      const res = await createDshRpc().call<Partial<ViewLayoutResult>>(RPC.viewLayoutGet, { args: { viewId } })
      const columns = (Array.isArray(res?.columns) ? res.columns : []).map((c) => ({
        field: String(c?.field ?? ''),
        label: String(c?.label ?? ''),
      }))
      const available = (Array.isArray(res?.available) ? res.available : []).map((c) => ({
        field: String(c?.field ?? ''),
        label: String(c?.label ?? ''),
      }))
      return {
        viewId: String(res?.viewId ?? viewId),
        title: String(res?.title ?? ''),
        columns,
        available,
        evidence: String(res?.evidence ?? 'none'),
        hidden: res?.hidden === true,
        version: String(res?.version ?? ''),
        contractPath: String(res?.contractPath ?? ''),
      }
    },
    viewLayoutSave: async (viewId, columns, opts) => {
      const res = await createDshRpc().call<{ ok?: boolean; version?: string; title?: string; hidden?: boolean }>(
        RPC.viewLayoutSave,
        {
          args: {
            viewId,
            columns,
            ...(opts?.title !== undefined && opts.title !== '' ? { title: opts.title } : {}),
            ...(opts?.order !== undefined && opts.order.length > 0 ? { order: [...opts.order] } : {}),
            ...(opts?.hidden !== undefined ? { hidden: opts.hidden } : {}),
          },
        },
      )
      return {
        ok: res?.ok === true,
        version: String(res?.version ?? ''),
        title: String(res?.title ?? ''),
        hidden: res?.hidden === true,
      }
    },
    viewLayoutList: async (systemId) => {
      const res = await createDshRpc().call<{ views?: unknown[] }>(RPC.viewLayoutList, { args: { systemId } })
      const views = (Array.isArray(res?.views) ? res.views : []).map((v) => {
        const item = v as Record<string, unknown>
        return {
          viewId: String(item?.viewId ?? ''),
          title: String(item?.title ?? ''),
          hidden: item?.hidden === true,
        }
      })
      return { views: views.filter((v) => v.viewId !== '') }
    },
  }
}

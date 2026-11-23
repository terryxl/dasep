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
  /** 这张表单的「页面功能按钮」（契约里真有 create/update/delete 才出现，含被隐藏的）。 */
  reflectActions(viewId: string): Promise<{ deployed: boolean; viewId: string; ops: ReflectActionDto[]; error?: string }>
  /** 执行一次真实写操作：`create` 传 `body`；`update` 传 `id` + `body`；`delete` 传 `id`。 */
  reflectCall(
    viewId: string,
    kind: 'create' | 'update' | 'delete',
    args: { id?: string | number; body?: Record<string, unknown> },
  ): Promise<ReflectCallDto>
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
    opts?: { title?: string; order?: readonly string[]; hidden?: boolean; hiddenActions?: readonly string[] },
  ): Promise<{ ok: boolean; version: string; title: string; hidden: boolean }>
  /** 读**整份契约源码**（正式文件原文，含外壳）。 */
  contractSourceGet(systemId: string): Promise<ContractSourceDto>
  /** 当前部署形态：`saas` = 云端下发策略 + 云端审批；`local` = 读本地 `config/business-approval.json`，
   *  同样建单（审核人是本人）。**只影响执行侧与文案**，不影响"要不要审"的判定。 */
  deploymentMode(): Promise<string>
  /** 关联字段（`company_id` 这种）的**实时选项**：契约 `x-refs` 指向哪个接口就查哪个，
   *  每次打开表单都重查，所以新建的记录立刻能选到（不是录制快照）。 */
  reflectRefOptions(viewId: string): Promise<{
    options: Record<string, { value: string; label: string }[]>
    sources: Record<string, string>
    errors: Record<string, string>
  }>
  /** 整体保存契约源码（校验不过不落盘；旧版本进 history/）。 */
  contractSourceSave(
    systemId: string,
    text: string,
  ): Promise<{ ok: boolean; version: string; endpoints: number; previous: string; unchanged?: boolean }>
  /** 读某业务系统的**自定义审批档位**（一个系统一个文件，独立于契约）。 */
  approvalOverridesGet(systemId: string): Promise<{
    mode: string
    systemId: string
    filePath: string
    exists: boolean
    updatedAt: number
    ops: Record<string, ApprovalOverrideEffect>
    error?: string
  }>
  /** 设一个按钮的档位（`effect: null` = 删掉该键，回到"跟随默认"）。写完立即刷新业务目录。 */
  approvalOverridesSet(
    systemId: string,
    toolId: string,
    effect: ApprovalOverrideEffect | null,
  ): Promise<{ ok?: boolean; systemId?: string; toolId?: string; override?: ApprovalOverrideEffect | null; ops?: Record<string, ApprovalOverrideEffect>; revision?: string; error?: string }>
}

/** 「契约源码」页签首屏数据。 */
export interface ContractSourceDto {
  systemId: string
  path: string
  version: string
  text: string
  endpoints: number
}

/** 设置页左菜单一项。 */
export interface ViewLayoutEntryDto {
  viewId: string
  title: string
  hidden: boolean
}

/** 一张表单的「页面功能按钮」一项（新增 / 修改 / 删除）。 */
export interface ReflectActionDto {
  kind: 'create' | 'update' | 'delete'
  method: string
  path: string
  /** 契约里的中文名（可能为空） */
  label: string
  /** `x-risk-level`（空 = 契约没标） */
  riskLevel: string
  /** 已被用户关掉（设置页可以再打开，全域数映不出按钮） */
  hidden: boolean
  /** 按钮的稳定身份（能力 id `系统.资源.动作`）：自定义审批档位就以它为键 */
  toolId: string
  /** 当前自定义档位；`null` = 跟随全局默认（该系统的档位文件里没这个键） */
  override: ApprovalOverrideEffect | null
  /** 当前实际生效的判定动作（自定义优先，其次全局默认） */
  effective: 'approve' | 'pass' | 'block' | 'redact' | 'limit' | 'unknown'
}

/** 自定义审批档位三值（第四档"跟随默认"= 不设键，用 `null` 表示）。 */
export type ApprovalOverrideEffect = 'approve' | 'pass' | 'block'

/** 一次写调用的结果（后端真实 HTTP 状态与响应体）。 */
export interface ReflectCallDto {
  ok: boolean
  status: number
  body: string
  error?: string
  method?: string
  path?: string
  /**
   * 命中审批、**本次没有执行**（后端 `pageWriteGate` 返回 `approve-required`）。
   *
   * ★ 重要：这种结果的 `ok` 是 `false`（因为上游一个字都没发），但它**不是失败** ——
   *   页面必须显示「已提交审核 + 单号」，否则用户看到的是"删除失败"，
   *   会以为要重试，而重试只会多建一张单（2026-11-20 实报）。
   */
  pending?: boolean
  /** 审批单 id（审批中心能按它定位）。 */
  taskId?: string
  /** 人读单号（`AP-YYYYMMDD-NNNN`），直接给用户看这一串。 */
  ticketCode?: string
}

const RPC = {
  tableQuery: 'dasep-business/business/tableQuery',
  reflectQuery: 'dasep-business/business/reflectQuery',
  viewLayoutGet: 'dasep-business/business/viewLayoutGet',
  viewLayoutList: 'dasep-business/business/viewLayoutList',
  viewLayoutSave: 'dasep-business/business/viewLayoutSave',
  reflectActions: 'dasep-business/business/reflectActions',
  reflectCall: 'dasep-business/business/reflectCall',
  contractSourceGet: 'dasep-business/business/contractSourceGet',
  contractSourceSave: 'dasep-business/business/contractSourceSave',
  deployment: 'dasep-business/business/deployment',
  reflectRefOptions: 'dasep-business/business/reflectRefOptions',
  approvalOverridesGet: 'dasep-business/business/approvalOverridesGet',
  approvalOverridesSet: 'dasep-business/business/approvalOverridesSet',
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
            ...(opts?.hiddenActions !== undefined ? { hiddenActions: [...opts.hiddenActions] } : {}),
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
    reflectActions: async (viewId) => {
      const res = await createDshRpc().call<{ deployed?: boolean; viewId?: string; ops?: unknown[]; error?: string }>(
        RPC.reflectActions,
        // 两种形状都带上：后端历史上有「读顶层」和「读 args」两版，谁也说不准此刻跑的是哪版。
        { viewId, args: { viewId } },
      )
      const ops = (Array.isArray(res?.ops) ? res.ops : []).map((raw) => {
        const item = raw as Record<string, unknown>
        const kind = String(item?.kind ?? '')
        const override = String(item?.override ?? '')
        const effective = String(item?.effective ?? '')
        return {
          kind: (kind === 'create' || kind === 'update' || kind === 'delete' ? kind : 'create') as
            | 'create'
            | 'update'
            | 'delete',
          method: String(item?.method ?? ''),
          path: String(item?.path ?? ''),
          label: String(item?.label ?? ''),
          riskLevel: String(item?.riskLevel ?? ''),
          hidden: item?.hidden === true,
          toolId: String(item?.toolId ?? ''),
          override: (override === 'approve' || override === 'pass' || override === 'block' ? override : null) as
            | ApprovalOverrideEffect
            | null,
          effective: (['approve', 'pass', 'block', 'redact', 'limit'].includes(effective) ? effective : 'unknown') as
            ReflectActionDto['effective'],
        }
      })
      return {
        deployed: res?.deployed === true,
        viewId: String(res?.viewId ?? viewId),
        ops: ops.filter((op) => op.path !== ''),
        ...(typeof res?.error === 'string' && res.error !== '' ? { error: res.error } : {}),
      }
    },
    reflectCall: async (viewId, kind, args) => {
      const inner = {
        ...(args.id !== undefined ? { id: args.id } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
      }
      // ★ 顶层只放 `args`：DSH 的 RPC 信封会把 `payload.args` 摘出来交给 handler，
      //   写在顶层的 `viewId` / `kind` 到不了后端（会退化成「收到 id,body」→ 缺少写操作类型）
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.reflectCall, {
        args: { viewId, kind, args: inner },
      })
      return {
        ok: res?.ok === true,
        status: typeof res?.status === 'number' ? res.status : 0,
        body: String(res?.body ?? ''),
        ...(typeof res?.error === 'string' && res.error !== '' ? { error: res.error } : {}),
        ...(typeof res?.method === 'string' ? { method: res.method } : {}),
        ...(typeof res?.path === 'string' ? { path: res.path } : {}),
        // ★ 命中审批：`pending` / `taskId` / `ticketCode` 必须原样带到调用方 ——
        //   早先这里只挑 `ok/status/body/error`，页面就把"已建单"显示成"失败"。
        ...(res?.pending === true ? { pending: true } : {}),
        ...(typeof res?.taskId === 'string' && res.taskId !== '' ? { taskId: res.taskId } : {}),
        ...(typeof res?.ticketCode === 'string' && res.ticketCode !== '' ? { ticketCode: res.ticketCode } : {}),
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
    contractSourceGet: async (systemId) => {
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.contractSourceGet, { args: { systemId } })
      return {
        systemId: String(res?.systemId ?? systemId),
        path: String(res?.path ?? ''),
        version: String(res?.version ?? ''),
        text: String(res?.text ?? ''),
        endpoints: typeof res?.endpoints === 'number' ? res.endpoints : 0,
      }
    },
    contractSourceSave: async (systemId, text) => {
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.contractSourceSave, {
        args: { systemId, text },
      })
      return {
        ok: res?.ok === true,
        version: String(res?.version ?? ''),
        endpoints: typeof res?.endpoints === 'number' ? res.endpoints : 0,
        previous: String(res?.previous ?? ''),
        ...(res?.unchanged === true ? { unchanged: true as const } : {}),
      }
    },
    deploymentMode: async () => {
      const res = await createDshRpc().call<{ mode?: string }>(RPC.deployment, {})
      return typeof res?.mode === 'string' ? res.mode : ''
    },
    reflectRefOptions: async (viewId) => {
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.reflectRefOptions, {
        viewId,
        args: { viewId },
      })
      const options = (res?.options ?? {}) as Record<string, { value: string; label: string }[]>
      return {
        options,
        sources: (res?.sources ?? {}) as Record<string, string>,
        errors: (res?.errors ?? {}) as Record<string, string>,
      }
    },
    approvalOverridesGet: async (systemId) => {
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.approvalOverridesGet, { args: { systemId } })
      const raw = (res?.ops ?? {}) as Record<string, unknown>
      const ops: Record<string, ApprovalOverrideEffect> = {}
      for (const [toolId, effect] of Object.entries(raw)) {
        if (effect === 'approve' || effect === 'pass' || effect === 'block') ops[toolId] = effect
      }
      return {
        mode: String(res?.mode ?? ''),
        systemId: String(res?.systemId ?? systemId),
        filePath: String(res?.filePath ?? ''),
        exists: res?.exists === true,
        updatedAt: typeof res?.updatedAt === 'number' ? res.updatedAt : 0,
        ops,
        ...(typeof res?.error === 'string' && res.error !== '' ? { error: res.error } : {}),
      }
    },
    approvalOverridesSet: async (systemId, toolId, effect) => {
      const res = await createDshRpc().call<Record<string, unknown>>(RPC.approvalOverridesSet, {
        args: { systemId, toolId, effect },
      })
      return {
        ...(res?.ok === true ? { ok: true as const } : {}),
        systemId: String(res?.systemId ?? systemId),
        toolId: String(res?.toolId ?? toolId),
        override: (res?.override ?? null) as ApprovalOverrideEffect | null,
        ops: (res?.ops ?? {}) as Record<string, ApprovalOverrideEffect>,
        revision: String(res?.revision ?? ''),
        ...(typeof res?.error === 'string' && res.error !== '' ? { error: res.error } : {}),
      }
    },
  }
}

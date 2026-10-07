/**
 * DSH（DeepSeek Harness）RPC 数据契约 —— DASE Desktop 消费的最小子集。
 *
 * 类型镜像自 vendor/deepseek-harness/packages/api/session-controller/src/types.ts
 * （只读参考，不 import 其前端组件；此处按需复制并保持字段名/结构一致）。
 *
 * 来源映射（可溯源）：
 * - ModelSelection / ModelCatalogModel / ModelProviderGroup / ModelCatalogFailure /
 *   ModelCatalog / SessionCreateRequest / SessionCreateValue /
 *   SessionSelectModelRequest / SessionSelectModelValue
 *   → session-controller/src/types.ts
 * - RPC 线格式（client-request / server-response 信封）→ client/connection/src/client/rpc.ts
 *
 * 若上游字段变更，只需同步本文件（适配层收敛点之一）。
 */

/** 一次模型选择：provider + model（可选推理强度）。 */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 目录中一个可选模型。 */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

/** 一个 provider 及其成功加载的模型目录。 */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** 一个目录加载失败的 provider（如未配置 API Key）。 */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** 模型目录：默认选择 + 可用分组 + 失败分组。 */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** 至少有一个可用模型的 provider 路由。 */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** session.create 入参（全部可选）。 */
export interface SessionCreateRequest {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly agentPreset?: string
}

/** session.create 返回值。 */
export interface SessionCreateValue {
  readonly sessionId: string
  readonly agentPreset?: string
}

/** session.selectModel 入参：必须携带 sessionId。 */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: string
}

/** session.selectModel 返回值。 */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** 会话列表条目（session.list 的 items 元素）。 */
export interface SessionListItem {
  readonly id: string
  readonly title?: string
  readonly model?: ModelSelection
  readonly workspaceId?: string
  readonly cwd?: string
}

// ─── DASEP 工具 API（channel=dasep，独立于官方 RPC；契约镜像自 dasep-common/types/dsh-tools.types.ts）───

/** 工具 API 方法名（斜杠格式，与 DSH 端点风格一致）。 */
export const DASEP_TOOLS_METHODS = {
  uploadDayLogs: 'logs/uploadDay',
} as const

/** logs/uploadDay 入参：日期（2026-10-07 / 2026-10-7 / 2026/10/7）。 */
export interface UploadDayLogsArgs {
  readonly date: string
}

/** logs/uploadDay 返回值（结构镜像 dasep-common archive.types 的 UploadDayLogsResult）。 */
export interface UploadDayLogsResult {
  readonly ok: boolean
  /** 归一化日期键（YYYY-MM-DD），即 ~/.dasep/logs/<dateKey>。 */
  readonly dateKey: string
  /** 被压缩的日志目录（~/.dasep/logs/<dateKey>）。 */
  readonly logDir: string
  /** 日志目录是否存在（不存在 → ok=false 且不上传）。 */
  readonly dirExists: boolean
  /** 压缩包路径（~/.dasep/logs/archive/<dateKey>.zip）。 */
  readonly archivePath: string
  /** 实际使用的压缩工具。 */
  readonly tool?: string
  /** 压缩是否成功。 */
  readonly compressed: boolean
  /** 是否已上传到 SaaS（云端不可达/拒绝 → false，压缩包保留本地）。 */
  readonly uploaded: boolean
  /** 压缩包条目数（可选）。 */
  readonly entries?: number
  /** 压缩包字节数。 */
  readonly bytes?: number
  /** 失败/未完成原因（成功时省略）。 */
  readonly error?: string
}

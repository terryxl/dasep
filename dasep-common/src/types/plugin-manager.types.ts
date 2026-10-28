/**
 * DSH 插件管理契约（market「插件」tab ↔ host/dasep-plugins 桥 ↔ DSH ctx.pluginManager）。
 *
 * 类型为 vendor `packages/boot/plugin-manager/src/types.ts` 的**最小镜像**（跨前后端共用，
 * 不依赖 DSH vendor 类型包）。字段语义与 DSH 原类型一一对应，改动需两边同步。
 *
 * 插件管理完全走 DSH 内置闭环：本桥只做 RPC 透传（listBundles / listPlugins / inspect /
 * install / setBundleEnabled / setPluginEnabled / remove / registries），安装 / 加载 /
 * 启用 / 卸载的执行都在 DSH pluginManager 内完成（pnpm add → manifest 变更 → HMR 热重载）。
 */
export type PluginReadOnlyReason = 'management-required' | 'unaddressable'

/** 一个安装包声明的 DSH peer 版本不满足运行版本（需要豁免才能启用）。 */
export interface PluginIncompatible {
  name: string
  version: string
  runtimeVersion: string
  peers: Record<string, string>
}

/** 插件管理操作的结构化错误（前端按 code 展示原因）。 */
export interface PluginManagementError {
  code:
    | PluginReadOnlyReason
    | 'unknown-plugin'
    | 'invalid-spec'
    | 'ambiguous-install'
    | 'not-bundle'
    | 'not-removable'
    | 'stop-profile'
    | 'bundle-in-use'
    | 'stale-approval'
    | 'incompatible-version'
    | 'operation-error'
  diagnostic?: string
  incompatible?: PluginIncompatible[]
}

/** bundle patch 声明的一行（一个运行时条目）。 */
export interface PluginBundleRow {
  rowId: string
  moduleName: string
  /** 本地展示元数据。 */
  meta?: Record<string, unknown>
  /** 活着且 id 匹配的 Loader 条目。 */
  entryId?: string
}

/** 一个已安装 / 安装包自带的 bundle（插件 tab 列表卡片数据源）。 */
export interface PluginBundleInfo {
  name: string
  version?: string
  /** 本地展示文本 / 元数据诊断。 */
  meta?: Record<string, unknown>
  /** 包 manifest 的 description（未翻译）。 */
  description?: string
  /** 已在 profile manifest 选中（启用）。 */
  enabled: boolean
  /** profile 自己的依赖持有该包；false = dsh 安装自带。 */
  installed: boolean
  /** 安装包自带、可供用户打开的可选 bundle。 */
  optional: boolean
  /** 是否可卸载。 */
  removable: boolean
  readOnlyReason?: PluginReadOnlyReason
  error?: PluginManagementError
  /** patch 声明的行（按声明顺序）。 */
  rows: PluginBundleRow[]
  /** patch 未声明但会改动的内置行。 */
  overrides: string[]
}

/** 一个运行 profile 条目及其持久化控制可用性（行粒度启停）。 */
export interface PluginInfo {
  entryId: string
  moduleName: string
  meta?: Record<string, unknown>
  enabled: boolean
  fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null
  patchId?: string
  readOnlyReason?: PluginReadOnlyReason
}

/** 安装来源 registry：http(s) URL，或 null = pnpm 自己配置的。 */
export type PluginRegistry = string | null

/** 可问询的 registry 列表。 */
export interface PluginRegistries {
  registry: PluginRegistry
  fallbackRegistries: readonly PluginRegistry[]
  /** pnpm 自身配置的 URL（读不到为 null）。 */
  resolved: string | null
}

/** 包操作失败分类。 */
export type PluginInstallFailureKind =
  | 'pnpm-missing'
  | 'timeout'
  | 'not-found'
  | 'no-matching-version'
  | 'network'
  | 'disk-full'
  | 'permission'
  | 'build-blocked'
  | 'integrity'
  | 'unknown'

/** 一次 pnpm 运行的完整结果（安装日志在 output）。 */
export interface PluginPackageResult {
  exitCode: number
  output: string
  truncated: boolean
  logPath: string
  kind?: PluginInstallFailureKind
  timedOut?: boolean
  incompatible?: PluginIncompatible[]
}

/** 持久化变更与应用结果（install / setEnabled / remove 通用返回）。 */
export interface PluginChangeResult {
  changed: boolean
  /** cancelled = 被停止的安装，文件已还原。 */
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  stage: 'install' | 'enable' | 'remove'
  target: string
  enabled?: boolean
  error?: PluginManagementError
  warnings?: string[]
  packageResult?: PluginPackageResult
  /** 安装成功后新增的 bundle 名。 */
  bundle?: string
  pendingBuilds?: string[]
  approvedBuilds?: string[]
  registries?: PluginRegistry[]
  failedAt?: 'registry' | 'spec-host'
}

/** 安装请求 id（启动一次安装时生成，用于等待 / 取消）。 */
export type PluginInstallRequestId = string

/** 安装参数（enabled=false 只装不启用；registry 指定优先源）。 */
export interface PluginInstallOptions {
  enabled?: boolean
  registry?: PluginRegistry
}

/** inspect 参数。 */
export interface PluginInspectOptions {
  registry?: PluginRegistry
}

/** 安装 spec 形态。 */
export type PluginInstallSpecKind = 'registry' | 'path' | 'git' | 'tarball'

/** inspect 拒绝原因。 */
export type PluginInspectProblem =
  | 'invalid-spec'
  | 'already-installed'
  | 'not-found'
  | 'not-a-package'
  | 'not-a-bundle'
  | 'network'
  | 'unknown'

/** inspect 结果：安装前先看 spec 指向什么。 */
export type PluginSpecInspection =
  | {
      status: 'accepted'
      kind: PluginInstallSpecKind
      name?: string
      version?: string
      description?: string
      /** 是否声明 bundle patch；null = spec 形态无法确定。 */
      bundle: boolean | null
      registry: PluginRegistry
      host?: string
    }
  | {
      status: 'refused'
      problem: PluginInspectProblem
      reason: string
      registries?: PluginRegistry[]
    }

/** 取消安装结果。 */
export interface PluginInstallCancellation {
  status: 'cancelled' | 'too-late' | 'not-running'
}

/** 桥 RPC 返回：安装（installBundle 已 await 到 settle；requestId 供前端后续取消）。 */
export interface PluginInstallOutcome {
  requestId: PluginInstallRequestId
  result: PluginChangeResult
}

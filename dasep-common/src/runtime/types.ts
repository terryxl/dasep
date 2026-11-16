/**
 * 运行时依赖契约（单一真源 runtime-dependencies.yml 的 TypeScript 形状）。
 *
 * 定位：**纯类型 + 纯函数，零 runtime 依赖**，浏览器安全。
 * 真源文件放仓库根目录（不是 config/ —— 那是会被播种到 ~/.dasep/config/ 的用户运行时配置）。
 * 口径见 docs/dasep/runtime-dependencies.zh.md。
 *
 * 注意：本目录通过 `@dasep-ai/common/runtime` 子路径导出，不从 src/index.ts 的
 * `export *` 暴露 —— 解析器的默认 IO 实现依赖 node:fs / node:child_process，
 * 进根入口会把 Node 专属模块带进浏览器包（见 src/index.browser.ts 头部说明）。
 */

export type RuntimeKind = 'node' | 'pnpm' | 'python'

/** 分发等级：core 进主包；on-demand 首次用到时下载；never 运行时生成/复用系统。 */
export type BundleTier = 'core' | 'on-demand' | 'never'

export type RuntimeSource = 'override' | 'user' | 'bundle' | 'system'

export type CapabilityState = 'ready' | 'missing' | 'available-not-installed'

export type SeedPolicy = 'build-only' | 'preserve-user-edits' | 'merge-defaults'

export interface RuntimeSpec {
  /** 版本范围约束或精确 pin（如 node 的 `>=24.9.0`、pnpm 的 `11.28.5`）。 */
  version: string
  /**
   * 版本真源定位（如 `vendor/deepseek-harness/package.json#engines.node`）。
   * ★ 不是本机 `node -v` / `pnpm -v` 的结果；守卫测试会按此键逐项比对 vendor，
   *   vendor 升级后不改这里就报错，防止把本机版本误写成项目约束。
   */
  source?: string
  required: boolean
  bundle: BundleTier
  /** probe 命令（不含解释器本身），如 ["--version"]。 */
  probe?: string[]
  /** 该运行时需要另一个运行时才能启动（pnpm 需要 node）。 */
  needsRuntime?: RuntimeKind
  note?: string
}

export interface PythonPackageSpec {
  name: string
  version?: string
  /** 安装后处理策略，如 `none` 表示不跑 `playwright install chromium`。 */
  postInstall?: string
}

export interface CapabilityProbe {
  /** 第一个元素通常是解释器名，会被替换为实际 executable。 */
  command: string[]
  /** stdout 需包含该子串（可选）。 */
  expect?: string
}

export interface ModelSpec {
  id: string
  sha256?: string
  url?: string
}

export interface CapabilitySpec {
  owners: string[]
  bundle: BundleTier
  /** 缺省为 python。 */
  runtime?: RuntimeKind
  pythonPackages?: Array<string | PythonPackageSpec>
  probe?: CapabilityProbe
  models?: ModelSpec[]
  note?: string
}

export interface ResourceSpec {
  id: string
  /** 相对仓库根；允许 `<module>` 占位符，由收集器展开。 */
  from: string
  /** 相对安装包 resources/。 */
  to: string
  seed: SeedPolicy
  note?: string
}

export interface RuntimeDepsPolicy {
  /** dev-only：仅 dev 且 probe 通过才允许回落系统解释器；release 一律禁止。 */
  allowSystemFallback: 'dev-only' | 'always' | 'never'
  targetPlatforms: string[]
  runtimeRootEnv: string
  bundleRootEnv: string
  resourceDirEnv: string
}

export interface RuntimeDependenciesManifest {
  version: 1
  policy: RuntimeDepsPolicy
  runtimes: Record<RuntimeKind, RuntimeSpec>
  capabilities: Record<string, CapabilitySpec>
  resources: ResourceSpec[]
}

export interface ValidationOk<T> {
  ok: true
  value: T
}

export interface ValidationFail {
  ok: false
  errors: string[]
}

export type ValidationResult<T> = ValidationOk<T> | ValidationFail

/** 注入式 IO：让解析器成为纯逻辑，可在无真实机器的守卫测试里替换。 */
export interface RuntimeIO {
  env(name: string): string | undefined
  exists(path: string): boolean
  /** 同步跑一次探测命令；返回 ok 与 stdout（不抛）。 */
  runProbe(executable: string, args: string[]): { ok: boolean; stdout?: string }
  platform: string
  arch: string
  /** 用户数据根（~/.dasep）。 */
  dataRoot: string
  join(...parts: string[]): string
  /** runtime-status.json 中该能力是否已标记 ready（可选，缺省认为存在即 ready）。 */
  capabilityReady?(id: string): boolean
}

export interface ResolveOptions {
  manifest: RuntimeDependenciesManifest
  io: RuntimeIO
  /** 是否开发形态（决定 dev-only 的系统回落是否放行）。默认由 io.env('DASEP_ENV') 推断。 */
  dev?: boolean
  /** 覆盖用户运行时根（默认 <dataRoot>/runtime/<platform>-<arch>/<digest>）。 */
  runtimeRoot?: string
  /** 覆盖随包运行时根（默认读 policy.bundleRootEnv）。 */
  bundleRoot?: string
  /**
   * 兼容性覆盖：老代码里的私有 env（如 DASEP_OPENAPI_FORGE_PYTHON / VIDEO_HUB_PYTHON）
   * 由消费端读出后传进来，优先级高于 DASEP_<KIND>_EXECUTABLE。
   * P1 收敛完成后这些老 env 只作为过渡别名存在。
   */
  overrideExecutable?: string
}

export interface InstallTarget {
  type: 'capability' | 'runtime'
  id: string
}

export interface RuntimeResolution {
  kind: RuntimeKind
  executable: string
  /** 站点包 / node_modules 目录（若有）。 */
  packagesDir?: string
  source: RuntimeSource
  digest: string
  ready: boolean
  missing: string[]
  hint?: string
  installTarget?: InstallTarget
}

export interface CapabilityResolution {
  id: string
  state: CapabilityState
  runtime?: RuntimeResolution
  missing: string[]
  hint?: string
  installTarget?: InstallTarget
}

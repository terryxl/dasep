/**
 * 运行时统一解析器（唯一入口，纯逻辑 + 注入式 IO）。
 *
 * 固定顺序：显式覆盖 → 用户运行时根 → 随包 payload → 系统 PATH（仅 dev 且 probe 通过）。
 * 所有 sidecar / 技能脚本必须走这里，禁止再出现 resolvePython() / pythonExecutable()
 * 这类私有实现。口径见 docs/dasep/runtime-dependencies.zh.md §5。
 */
import { capabilityRuntime, manifestDigest } from './manifest.ts'
import type {
  CapabilityResolution,
  CapabilitySpec,
  CapabilityState,
  InstallTarget,
  ResolveOptions,
  RuntimeDependenciesManifest,
  RuntimeIO,
  RuntimeKind,
  RuntimeResolution,
  RuntimeSource,
} from './types.ts'

/** 平台-架构目录名（与 runtime.json 的 platform/arch 对齐）。 */
export function runtimeSlot(io: RuntimeIO): string {
  return `${io.platform}-${io.arch}`
}

/** 默认用户运行时根：<dataRoot>/runtime/<platform>-<arch>/<digest>/ */
export function defaultRuntimeRoot(manifest: RuntimeDependenciesManifest, io: RuntimeIO, slot = runtimeSlot(io)): string {
  return io.join(io.dataRoot, 'runtime', slot, manifestDigest(manifest))
}

/** 各运行时在 dependencies/ 下的候选可执行路径（相对 root）。 */
export function runtimeExecutableCandidates(kind: RuntimeKind, platform: string): string[] {
  const win = platform === 'win32'
  switch (kind) {
    case 'python':
      return win
        ? ['dependencies/python/Scripts/python.exe', 'dependencies/python/python.exe', 'python/Scripts/python.exe']
        : ['dependencies/python/bin/python', 'dependencies/python/bin/python3', 'python/bin/python3']
    case 'node':
      return win
        ? ['dependencies/node/node.exe', 'dependencies/node/bin/node.exe']
        : ['dependencies/node/bin/node']
    case 'pnpm':
      // pnpm 是 js 入口，需由内置 node 执行；这里只负责定位
      return ['dependencies/pnpm/bin/pnpm.cjs', 'dependencies/pnpm/bin/pnpm.mjs', 'dependencies/pnpm/pnpm.cjs']
  }
}

/** 站点包 / 模块目录（可选，用于 UI 展示与探测）。 */
export function runtimePackagesDir(kind: RuntimeKind, root: string, io: RuntimeIO): string | undefined {
  const win = io.platform === 'win32'
  if (kind === 'python') {
    return win ? io.join(root, 'dependencies/python/Lib/site-packages') : io.join(root, 'dependencies/python/lib/site-packages')
  }
  if (kind === 'pnpm') return io.join(root, 'dependencies/pnpm/node_modules')
  return undefined
}

/** 系统 PATH 上的候选命令（不含路径，必须靠 probe 验证）。 */
function systemCandidates(kind: RuntimeKind, platform: string): string[] {
  switch (kind) {
    case 'python':
      return platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']
    case 'node':
      return ['node']
    case 'pnpm':
      return ['pnpm']
  }
}

function isPathLike(v: string): boolean {
  return v.includes('/') || v.includes('\\')
}

function isDev(opts: ResolveOptions): boolean {
  if (opts.dev !== undefined) return opts.dev
  const env = opts.io.env('DASEP_ENV') ?? opts.io.env('NODE_ENV') ?? ''
  return env === 'dev' || env === 'development'
}

function systemFallbackAllowed(manifest: RuntimeDependenciesManifest, opts: ResolveOptions): boolean {
  const policy = manifest.policy.allowSystemFallback
  if (policy === 'never') return false
  if (policy === 'always') return true
  return isDev(opts)
}

/** 覆盖用的环境变量名：DASEP_PYTHON_EXECUTABLE / DASEP_NODE_EXECUTABLE / DASEP_PNPM_EXECUTABLE。 */
export function overrideEnvName(kind: RuntimeKind): string {
  return `DASEP_${kind.toUpperCase()}_EXECUTABLE`
}

function probeArgs(manifest: RuntimeDependenciesManifest, kind: RuntimeKind): string[] {
  const probe = manifest.runtimes[kind]?.probe
  return probe && probe.length > 1 ? probe.slice(1) : ['--version']
}

function failure(kind: RuntimeKind, digest: string, missing: string[], target: InstallTarget): RuntimeResolution {
  return {
    kind,
    executable: '',
    source: 'system',
    digest,
    ready: false,
    missing,
    hint: `运行时 ${kind} 未就绪：${missing[0] ?? '未找到'}。可在设置页「运行时依赖」点击「安装依赖」，或用 ${overrideEnvName(kind)} 指向已有解释器。`,
    installTarget: target,
  }
}

function success(
  kind: RuntimeKind,
  executable: string,
  source: RuntimeSource,
  digest: string,
  packagesDir?: string,
): RuntimeResolution {
  return { kind, executable, source, digest, ready: true, missing: [], ...(packagesDir ? { packagesDir } : {}) }
}

/** 解析某类运行时的可执行文件。纯逻辑：所有文件系统/进程访问都在 io 里。 */
export function resolveRuntime(kind: RuntimeKind, opts: ResolveOptions): RuntimeResolution {
  const { manifest, io } = opts
  const digest = manifestDigest(manifest)
  const target: InstallTarget = { type: 'runtime', id: kind }

  // 1. 显式覆盖：opts.overrideExecutable（兼容旧 env）/ DASEP_<KIND>_EXECUTABLE
  const override = opts.overrideExecutable || io.env(overrideEnvName(kind))
  if (override) {
    if (!isPathLike(override) || io.exists(override)) return success(kind, override, 'override', digest)
  }

  // 2. 用户运行时根（可写，release 复制 payload / dev 联网安装的落点）
  const roots: Array<{ root: string; source: RuntimeSource }> = []
  const envRoot = io.env(manifest.policy.runtimeRootEnv)
  const defaultRoot = defaultRuntimeRoot(manifest, io)
  roots.push({ root: opts.runtimeRoot ?? envRoot ?? defaultRoot, source: 'user' })
  const bundled = opts.bundleRoot ?? io.env(manifest.policy.bundleRootEnv)
  if (bundled) roots.push({ root: bundled, source: 'bundle' })

  for (const { root, source } of roots) {
    for (const rel of runtimeExecutableCandidates(kind, io.platform)) {
      const exe = io.join(root, ...rel.split('/'))
      if (io.exists(exe)) return success(kind, exe, source, digest, runtimePackagesDir(kind, root, io))
    }
  }

  // 3. 系统 PATH：仅 dev + probe 通过；release 直接判失败
  if (!systemFallbackAllowed(manifest, opts)) {
    return failure(kind, digest, [
      `未找到随包/用户运行时，且当前为 release 形态（policy.allowSystemFallback=${manifest.policy.allowSystemFallback}），禁止回落系统 ${kind}`,
    ], target)
  }
  const args = probeArgs(manifest, kind)
  for (const cmd of systemCandidates(kind, io.platform)) {
    const r = io.runProbe(cmd, args)
    if (r.ok) return success(kind, cmd, 'system', digest)
  }
  return failure(kind, digest, [`系统 PATH 上的 ${systemCandidates(kind, io.platform).join(' / ')} 均无法通过 probe（${args.join(' ')}）`], target)
}

// ---- 能力探测结果缓存（TTL 30s，避免每次工具调用都 spawn python） ----
const PROBE_TTL_MS = 30_000
const probeCache = new Map<string, { ok: boolean; at: number }>()

export function clearProbeCache(): void {
  probeCache.clear()
}

function capabilityProbeOk(cap: CapabilitySpec, exe: string, io: RuntimeIO): boolean {
  if (!cap.probe) return true
  const args = cap.probe.command.slice(1)
  const key = `${exe}\u0000${args.join('\u0000')}\u0000${cap.probe.expect ?? ''}`
  const cached = probeCache.get(key)
  const now = Date.now()
  if (cached && now - cached.at < PROBE_TTL_MS) return cached.ok
  const r = io.runProbe(exe, args)
  const ok = r.ok && (cap.probe.expect ? (r.stdout ?? '').includes(cap.probe.expect) : true)
  probeCache.set(key, { ok, at: now })
  return ok
}

/** 解析能力状态：ready / missing / available-not-installed。 */
export function resolveCapability(id: string, opts: ResolveOptions): CapabilityResolution {
  const { manifest, io } = opts
  const cap = manifest.capabilities[id]
  if (!cap) {
    return {
      id,
      state: 'missing',
      missing: [`能力 ${id} 未在 runtime-dependencies.yml 声明`],
      hint: `能力 ${id} 未声明，请检查真源清单或模块 manifest 的 capabilities 引用。`,
    }
  }
  const target: InstallTarget = { type: 'capability', id }

  // never：运行时生成 / 复用系统，不进包也不需要安装
  if (cap.bundle === 'never') {
    return { id, state: 'ready', missing: [], installTarget: target }
  }

  const runtime = resolveRuntime(capabilityRuntime(cap), opts)
  if (!runtime.ready) {
    return {
      id,
      state: cap.bundle === 'on-demand' ? 'available-not-installed' : 'missing',
      runtime,
      missing: runtime.missing,
      hint: runtime.hint,
      installTarget: target,
    }
  }

  const ok = capabilityProbeOk(cap, runtime.executable, io) && (io.capabilityReady?.(id) ?? true)
  if (ok) return { id, state: 'ready', runtime, missing: [], installTarget: target }

  const state: CapabilityState = cap.bundle === 'on-demand' ? 'available-not-installed' : 'missing'
  const pkgNames = (cap.pythonPackages ?? []).map((p) => (typeof p === 'string' ? p : p.name))
  return {
    id,
    state,
    runtime,
    missing: [`能力 ${id} 的依赖未通过 probe${pkgNames.length ? `（需要 ${pkgNames.join(', ')}）` : ''}`],
    hint: `能力 ${id} 的依赖未就绪。请在设置页「运行时依赖」对 ${id} 点击「安装依赖」；on-demand 能力仅在首次使用时下载。`,
    installTarget: target,
  }
}

/** 一次性列出全部能力状态（供 dasep-runtime/status RPC 直接返回）。 */
export function resolveAllCapabilities(opts: ResolveOptions): CapabilityResolution[] {
  return Object.keys(opts.manifest.capabilities).map((id) => resolveCapability(id, opts))
}

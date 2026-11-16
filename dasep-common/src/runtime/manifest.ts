/**
 * runtime-dependencies.yml 的校验与归一化（纯函数，零依赖）。
 *
 * 真源由脚本用 js-yaml 读成 unknown 后交给 validateManifest；本文件不碰文件系统、
 * 不解析 YAML，保证浏览器端与守卫测试都能直接调用。
 */
import type {
  BundleTier,
  CapabilitySpec,
  PythonPackageSpec,
  ResourceSpec,
  RuntimeDependenciesManifest,
  RuntimeDepsPolicy,
  RuntimeKind,
  RuntimeSpec,
  SeedPolicy,
  ValidationResult,
} from './types.ts'

const RUNTIME_KINDS: RuntimeKind[] = ['node', 'pnpm', 'python']
const BUNDLE_TIERS: BundleTier[] = ['core', 'on-demand', 'never']
const SEED_POLICIES: SeedPolicy[] = ['build-only', 'preserve-user-edits', 'merge-defaults']

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

/** 稳定序列化（键排序），用于算清单摘要 —— 摘要变化即重建用户运行时目录。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
}

/**
 * 摘要输入：**只包含会影响「装出来的东西」的字段**。
 *
 * 为什么不能对整个 manifest 取哈希（2026-11-15 实测踩坑）：把 probe 从
 * `playwright.__version__` 改成 `importlib.metadata.version` 后 digest 变了，
 * 用户运行时目录跟着换 → 已装好的 venv 被判定不可用、白白重装一次。
 * 注释 / note / owners / probe / resources 都是元数据，改了不该触发重装。
 * 真正需要换目录的：运行时版本与来源、能力的 bundle 分级、python 包及版本、
 * postInstall、模型 pin、目标平台。
 */
export function digestInput(manifest: RuntimeDependenciesManifest): Record<string, unknown> {
  const runtimes = Object.fromEntries(
    Object.entries(manifest.runtimes).map(([kind, r]) => [kind, {
      version: r.version,
      ...(r.source ? { source: r.source } : {}),
      bundle: r.bundle,
      ...(r.needsRuntime ? { needsRuntime: r.needsRuntime } : {}),
    }]),
  )
  const capabilities = Object.fromEntries(
    Object.entries(manifest.capabilities).map(([id, c]) => [id, {
      bundle: c.bundle,
      runtime: c.runtime ?? 'python',
      pythonPackages: (c.pythonPackages ?? []).map((p) => (typeof p === 'string' ? { name: p } : p)),
      ...(c.models ? { models: c.models } : {}),
    }]),
  )
  return { version: manifest.version, runtimes, capabilities, targetPlatforms: manifest.policy.targetPlatforms }
}

/**
 * FNV-1a 32bit（双路混合降低碰撞概率）→ 16 位 hex。
 * 不用 node:crypto，保证浏览器安全；用途只是目录名分区，不是安全校验
 * （payload 的强校验用构建期 sha256，见 prepare-runtime.mjs）。
 */
export function manifestDigest(manifest: RuntimeDependenciesManifest): string {
  const text = stableStringify(digestInput(manifest))
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ((c << 5) | (c >>> 3)), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function parsePackage(v: unknown, where: string, errors: string[]): PythonPackageSpec | undefined {
  if (isNonEmptyString(v)) return { name: v }
  if (!isRecord(v)) {
    errors.push(`${where}: 包声明必须是字符串或对象`)
    return undefined
  }
  if (!isNonEmptyString(v.name)) {
    errors.push(`${where}: 缺少 name`)
    return undefined
  }
  const out: PythonPackageSpec = { name: v.name }
  if (v.version !== undefined) {
    if (!isNonEmptyString(v.version)) errors.push(`${where}(${v.name}).version 必须是字符串`)
    else out.version = v.version
  }
  if (v.postInstall !== undefined) {
    if (typeof v.postInstall !== 'string') errors.push(`${where}(${v.name}).postInstall 必须是字符串`)
    else out.postInstall = v.postInstall
  }
  return out
}

function parseRuntime(v: unknown, key: string, errors: string[]): RuntimeSpec | undefined {
  if (!isRecord(v)) {
    errors.push(`runtimes.${key}: 必须是对象`)
    return undefined
  }
  if (!isNonEmptyString(v.version)) errors.push(`runtimes.${key}.version 必须是非空字符串`)
  if (typeof v.required !== 'boolean') errors.push(`runtimes.${key}.required 必须是布尔值`)
  if (!BUNDLE_TIERS.includes(v.bundle as BundleTier)) {
    errors.push(`runtimes.${key}.bundle 必须是 ${BUNDLE_TIERS.join(' / ')}`)
  }
  const out: RuntimeSpec = {
    version: typeof v.version === 'string' ? v.version : '',
    required: v.required === true,
    bundle: v.bundle as BundleTier,
  }
  if (v.source !== undefined) {
    if (!isNonEmptyString(v.source)) errors.push(`runtimes.${key}.source 必须是非空字符串`)
    else out.source = v.source
  }
  if (v.probe !== undefined) {
    if (!Array.isArray(v.probe) || !v.probe.every(isNonEmptyString)) {
      errors.push(`runtimes.${key}.probe 必须是字符串数组`)
    } else out.probe = v.probe as string[]
  }
  if (v.needsRuntime !== undefined) {
    if (!RUNTIME_KINDS.includes(v.needsRuntime as RuntimeKind)) {
      errors.push(`runtimes.${key}.needsRuntime 必须是 ${RUNTIME_KINDS.join(' / ')}`)
    } else out.needsRuntime = v.needsRuntime as RuntimeKind
  }
  if (v.note !== undefined && typeof v.note === 'string') out.note = v.note
  return out
}

function parseCapability(v: unknown, key: string, errors: string[]): CapabilitySpec | undefined {
  if (!isRecord(v)) {
    errors.push(`capabilities.${key}: 必须是对象`)
    return undefined
  }
  if (!Array.isArray(v.owners) || !v.owners.every(isNonEmptyString) || v.owners.length === 0) {
    errors.push(`capabilities.${key}.owners 必须是非空字符串数组`)
  }
  if (!BUNDLE_TIERS.includes(v.bundle as BundleTier)) {
    errors.push(`capabilities.${key}.bundle 必须是 ${BUNDLE_TIERS.join(' / ')}`)
  }
  const out: CapabilitySpec = {
    owners: (v.owners as string[]) ?? [],
    bundle: v.bundle as BundleTier,
  }
  if (v.runtime !== undefined) {
    if (!RUNTIME_KINDS.includes(v.runtime as RuntimeKind)) {
      errors.push(`capabilities.${key}.runtime 必须是 ${RUNTIME_KINDS.join(' / ')}`)
    } else out.runtime = v.runtime as RuntimeKind
  }
  if (v.pythonPackages !== undefined) {
    if (!Array.isArray(v.pythonPackages)) errors.push(`capabilities.${key}.pythonPackages 必须是数组`)
    else {
      const pkgs = v.pythonPackages
        .map((p, i) => parsePackage(p, `capabilities.${key}.pythonPackages[${i}]`, errors))
        .filter((p): p is PythonPackageSpec => p !== undefined)
      const names = pkgs.map((p) => p.name)
      if (new Set(names).size !== names.length) {
        errors.push(`capabilities.${key}.pythonPackages 存在重复包名`)
      }
      out.pythonPackages = pkgs
    }
  }
  if (v.probe !== undefined) {
    if (!isRecord(v.probe) || !Array.isArray(v.probe.command) || !v.probe.command.every(isNonEmptyString)) {
      errors.push(`capabilities.${key}.probe.command 必须是字符串数组`)
    } else {
      out.probe = { command: v.probe.command as string[] }
      if (v.probe.expect !== undefined && typeof v.probe.expect === 'string') out.probe.expect = v.probe.expect
    }
  }
  if (v.models !== undefined) {
    if (!Array.isArray(v.models)) errors.push(`capabilities.${key}.models 必须是数组`)
    else out.models = v.models.filter(isRecord).map((m) => ({
      id: typeof m.id === 'string' ? m.id : '',
      ...(typeof m.sha256 === 'string' ? { sha256: m.sha256 } : {}),
      ...(typeof m.url === 'string' ? { url: m.url } : {}),
    }))
  }
  if (v.note !== undefined && typeof v.note === 'string') out.note = v.note
  return out
}

function parseResource(v: unknown, i: number, errors: string[]): ResourceSpec | undefined {
  if (!isRecord(v)) {
    errors.push(`resources[${i}]: 必须是对象`)
    return undefined
  }
  if (!isNonEmptyString(v.id)) errors.push(`resources[${i}].id 必须是非空字符串`)
  if (!isNonEmptyString(v.from)) errors.push(`resources[${i}].from 必须是非空字符串`)
  if (!isNonEmptyString(v.to)) errors.push(`resources[${i}].to 必须是非空字符串`)
  if (!SEED_POLICIES.includes(v.seed as SeedPolicy)) {
    errors.push(`resources[${i}].seed 必须是 ${SEED_POLICIES.join(' / ')}`)
  }
  return {
    id: typeof v.id === 'string' ? v.id : '',
    from: typeof v.from === 'string' ? v.from : '',
    to: typeof v.to === 'string' ? v.to : '',
    seed: v.seed as SeedPolicy,
    ...(typeof v.note === 'string' ? { note: v.note } : {}),
  }
}

function parsePolicy(v: unknown, errors: string[]): RuntimeDepsPolicy {
  const raw = isRecord(v) ? v : {}
  const allowSystemFallback = raw.allowSystemFallback
  if (!['dev-only', 'always', 'never'].includes(allowSystemFallback as string)) {
    errors.push('policy.allowSystemFallback 必须是 dev-only / always / never')
  }
  if (!Array.isArray(raw.targetPlatforms) || !raw.targetPlatforms.every(isNonEmptyString)) {
    errors.push('policy.targetPlatforms 必须是非空字符串数组')
  }
  return {
    allowSystemFallback: (allowSystemFallback as RuntimeDepsPolicy['allowSystemFallback']) ?? 'dev-only',
    targetPlatforms: (raw.targetPlatforms as string[]) ?? [],
    runtimeRootEnv: isNonEmptyString(raw.runtimeRootEnv) ? raw.runtimeRootEnv : 'DASEP_RUNTIME_ROOT',
    bundleRootEnv: isNonEmptyString(raw.bundleRootEnv) ? raw.bundleRootEnv : 'DASEP_BUNDLED_RUNTIME',
    resourceDirEnv: isNonEmptyString(raw.resourceDirEnv) ? raw.resourceDirEnv : 'DASEP_RESOURCE_DIR',
  }
}

/** 校验 + 归一化一份解析后的 yml 对象。失败时给出全部问题（不是只报第一条）。 */
export function validateManifest(raw: unknown): ValidationResult<RuntimeDependenciesManifest> {
  const errors: string[] = []
  if (!isRecord(raw)) return { ok: false, errors: ['真源根节点必须是对象'] }
  if (raw.version !== 1) errors.push('version 必须为 1')

  const policy = parsePolicy(raw.policy, errors)
  const runtimesRaw = isRecord(raw.runtimes) ? raw.runtimes : {}
  const runtimes = {} as Record<RuntimeKind, RuntimeSpec>
  for (const kind of RUNTIME_KINDS) {
    if (!(kind in runtimesRaw)) {
      errors.push(`runtimes.${kind}: 缺少声明`)
      continue
    }
    const parsed = parseRuntime(runtimesRaw[kind], kind, errors)
    if (parsed) runtimes[kind] = parsed
  }
  for (const key of Object.keys(runtimesRaw)) {
    if (!RUNTIME_KINDS.includes(key as RuntimeKind)) errors.push(`runtimes.${key}: 未知运行时类型`)
  }
  // node / pnpm 的版本必须锚定 vendor 声明，禁止写本机 `node -v` / `pnpm -v` 的结果。
  // 2026-11-15 曾误写为本机 22.22.2 / 11.7.0（vendor 实际 >=24.9.0 / 11.28.5）。
  for (const kind of ['node', 'pnpm'] as RuntimeKind[]) {
    const spec = runtimes[kind]
    if (!spec) continue
    if (!spec.source) errors.push(`runtimes.${kind}: 必须声明 source，指向 vendor 的版本声明键`)
    else if (!spec.source.startsWith('vendor/deepseek-harness/')) {
      errors.push(`runtimes.${kind}.source 必须指向 vendor/deepseek-harness/ 下的声明`)
    }
  }

  const capsRaw = isRecord(raw.capabilities) ? raw.capabilities : {}
  const capabilities: Record<string, CapabilitySpec> = {}
  for (const [key, value] of Object.entries(capsRaw)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) errors.push(`capabilities.${key}: id 只允许小写字母/数字/连字符`)
    const parsed = parseCapability(value, key, errors)
    if (parsed) capabilities[key] = parsed
  }
  // on-demand/never 之外的 core 能力必须声明 probe 或 pythonPackages，避免「声明了但永远探测不到」
  for (const [key, cap] of Object.entries(capabilities)) {
    if (cap.bundle === 'core' && !cap.probe && !cap.pythonPackages?.length) {
      errors.push(`capabilities.${key}: core 能力必须声明 probe 或 pythonPackages`)
    }
    if (cap.pythonPackages?.length && (cap.runtime ?? 'python') !== 'python') {
      errors.push(`capabilities.${key}: pythonPackages 只能用于 runtime: python`)
    }
  }

  const resources: ResourceSpec[] = []
  if (!Array.isArray(raw.resources)) errors.push('resources 必须是数组')
  else {
    raw.resources.forEach((v, i) => {
      const parsed = parseResource(v, i, errors)
      if (parsed) resources.push(parsed)
    })
    const ids = resources.map((r) => r.id)
    if (new Set(ids).size !== ids.length) errors.push('resources 存在重复 id')
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { version: 1, policy, runtimes, capabilities, resources } }
}

/** 归一化包名列表（字符串 → 对象），供安装脚本直接使用。 */
export function normalizedPackages(cap: CapabilitySpec): PythonPackageSpec[] {
  return (cap.pythonPackages ?? []).map((p) => (typeof p === 'string' ? { name: p } : p))
}

/** 该能力归属的运行时类型。 */
export function capabilityRuntime(cap: CapabilitySpec): RuntimeKind {
  return cap.runtime ?? 'python'
}

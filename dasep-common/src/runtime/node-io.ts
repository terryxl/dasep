/**
 * Node 侧 IO 实现 + runtime.json 加载（`@dasep-ai/common/runtime` 子路径专用）。
 *
 * ★ 本文件依赖 node:fs / node:child_process，**只允许 Node 端 import**。
 *   不要把它加进 src/index.ts 的 `export *` —— 会把 Node 专属模块带进浏览器包
 *   （见 src/index.browser.ts 头部说明）。
 *
 * ★ 真源是仓库根 `runtime-dependencies.yml`；运行期读的是构建期编译出的
 *   `runtime.json`（JSON，含校验通过的 manifest + payloadDigest）。
 *   common 保持零第三方依赖，所以**不解析 YAML** —— 编译由 scripts/prepare-runtime.mjs
 *   用 js-yaml 完成；这里只读 JSON。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { getDataRoot } from '../paths/index.ts'
import { validateManifest } from './manifest.ts'
import type { RuntimeDependenciesManifest, RuntimeIO } from './types.ts'

/** 创建默认 Node IO。测试可传 overrides 造隔离环境。 */
export function createNodeRuntimeIO(overrides: Partial<RuntimeIO> = {}): RuntimeIO {
  return {
    env: (name) => process.env[name],
    exists: (path) => existsSync(path),
    runProbe: (executable, args) => {
      try {
        const r = spawnSync(executable, args, {
          timeout: 8000,
          windowsHide: true,
          encoding: 'utf8',
          // 防止继承的 PATH 之外的注入；显式传 undefined 表示沿用当前环境
          env: process.env,
        })
        if (r.error || r.status !== 0) return { ok: false }
        return { ok: true, stdout: typeof r.stdout === 'string' ? r.stdout : '' }
      } catch {
        return { ok: false }
      }
    },
    platform: process.platform,
    arch: process.arch,
    dataRoot: getDataRoot(),
    join: (...parts) => join(...parts),
    ...overrides,
  }
}

/** 用户数据根（默认 ~/.dasep），暴露给脚本侧避免各自拼路径。 */
export function nodeDataRoot(): string {
  return getDataRoot() ?? join(homedir(), '.dasep')
}

/** runtime.json 的查找候选（按优先级）。 */
export function runtimeManifestCandidates(io: RuntimeIO = createNodeRuntimeIO()): string[] {
  const raw: Array<string | undefined> = [
    io.env('DASEP_RUNTIME_MANIFEST'),
    io.env('DASEP_RESOURCE_DIR') ? join(io.env('DASEP_RESOURCE_DIR')!, 'runtime.json') : undefined,
    io.env('DASEP_BUNDLED_RUNTIME') ? join(io.env('DASEP_BUNDLED_RUNTIME')!, 'runtime.json') : undefined,
    io.join(io.dataRoot, 'runtime', 'runtime.json'),
  ]
  return [...new Set(raw.filter((p): p is string => typeof p === 'string' && p.length > 0).map((p) => resolve(p)))]
}

export interface ManifestLoadResult {
  manifest: RuntimeDependenciesManifest | null
  path?: string
  errors: string[]
}

/**
 * 读取并校验运行期清单。任何一个候选存在但内容非法 → 报错而不是静默跳过
 * （避免「用户根目录有个坏 runtime.json，被悄悄回落到系统 python」）。
 */
export function loadRuntimeManifest(io: RuntimeIO = createNodeRuntimeIO()): ManifestLoadResult {
  for (const path of runtimeManifestCandidates(io)) {
    if (!io.exists(path)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      // 允许 runtime.json 包一层 { manifest, payloadDigest, ... }（对齐 vendor 契约）
      const inner = (parsed as { manifest?: unknown })?.manifest ?? parsed
      const result = validateManifest(inner)
      if (!result.ok) return { manifest: null, path, errors: result.errors }
      return { manifest: result.value, path, errors: [] }
    } catch (error) {
      return {
        manifest: null,
        path,
        errors: [`runtime.json 无法读取/解析：${error instanceof Error ? error.message : String(error)}`],
      }
    }
  }
  return {
    manifest: null,
    errors: ['未找到 runtime.json —— 请先运行 `node scripts/prepare-runtime.mjs`（dev 由 dev-all 自动执行）'],
  }
}

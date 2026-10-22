/**
 * dasep-module-registry —— 功能模块插件注册表（Step 1 骨架）。
 * 职责：扫描 dasep-modules 各模块的 plugin.manifest.yml，管理状态机（installed/enabled/disabled/errored），
 *       广播前后端联动事件（enabled/disabled/errored）。
 * 契约：dasep-common/src/module/module-registry.types.ts（ModuleRegistry / ModuleState / ModuleEvent）。
 * 说明：骨架阶段状态存内存 + 实时扫描磁盘；enable 时仅标记状态并广播，
 *       真正经 cordis ctx.plugin() 装配 backend.refs 能力留给 Step 2 接入。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import type { ModuleRegistry, ModuleState, ModuleEvent } from 'dasep-common'

/** 插件 id，与 cordis.yml 保持一致 */
export const name = 'dasep-module-registry'

/** cordis.yml 中声明的全部配置项 */
export interface ModuleRegistryConfig {
  /** 功能模块根目录；留空默认 <repoRoot>/dasep-modules */
  modules_dir?: string
  /** 是否落盘状态（Step 2 接 storage 后置 true） */
  persist_state?: boolean
}

interface ParsedManifest {
  id?: string
  name?: string
  version?: string
  requires?: string[]
  refs?: string[]
  backendKind?: 'cordis' | 'python'
}

/** 轻量 manifest 解析：只取注册表需要的字段（id/version/requires/refs/backend.kind），零依赖 */
function parseManifest(text: string): ParsedManifest {
  const get = (key: string): string | undefined => {
    const m = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(text)
    return m ? m[1].trim() : undefined
  }
  const inline = (anchor: string): string[] => {
    const m = new RegExp(`^\\s*${anchor}:\\s*\\[(.*)\\]`, 'm').exec(text)
    return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : []
  }
  const block = (anchor: string): string[] => {
    const out: string[] = []
    const lines = text.split(/\r?\n/)
    let capturing = false
    for (const line of lines) {
      const t = line.trim()
      if (t === `${anchor}:`) { capturing = true; continue }
      if (capturing) {
        if (/^-/.test(t)) { const v = t.replace(/^-\s*/, '').trim(); if (v) out.push(v) }
        else if (/^\S/.test(t)) capturing = false
      }
    }
    return out
  }

  const requires = [...inline('requires'), ...block('requires')]
  const refs = [...inline('refs'), ...block('refs')]

  let backendKind: 'cordis' | 'python' | undefined
  if (/\n\s*kind:\s*python\b/.test(`\n${text}`)) backendKind = 'python'
  else if (/^backend:\s*$/m.test(text)) backendKind = 'cordis'

  return { id: get('id'), name: get('name'), version: get('version'), requires, refs, backendKind }
}

/** 实时扫描 dasep-modules 各模块的 plugin.manifest.yml（同步，list/status 可同步返回） */
function scanModulesSync(modulesDir: string): ModuleState[] {
  const out: ModuleState[] = []
  let entries
  try {
    entries = readdirSync(modulesDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const mf = join(modulesDir, e.name, 'plugin.manifest.yml')
    let text: string
    try {
      text = readFileSync(mf, 'utf8')
    } catch {
      continue
    }
    const m = parseManifest(text)
    out.push({
      id: m.id ?? e.name,
      version: m.version ?? '0.0.0',
      status: 'installed',
      requires: m.requires ?? [],
      refs: m.refs ?? [],
      backendKind: m.backendKind,
    })
  }
  return out
}

export function apply(ctx: DasepContext, config: ModuleRegistryConfig = {}) {
  ctx.dasepLogger?.info('[module-registry] 已加载')

  const modulesDir = config.modules_dir?.trim()
    ? resolve(config.modules_dir)
    : resolve(process.cwd(), 'dasep-modules')

  /** 运行时覆盖（install/enable/disable 后的状态），优先于磁盘扫描 */
  const overrides = new Map<string, ModuleState>()
  const listeners = new Map<ModuleEvent, Set<(id: string) => void>>()

  const emit = (e: ModuleEvent, id: string): void => listeners.get(e)?.forEach((h) => h(id))

  const baseState = (id: string): ModuleState | undefined =>
    scanModulesSync(modulesDir).find((s) => s.id === id)

  const registry: ModuleRegistry = {
    list(): ModuleState[] {
      return scanModulesSync(modulesDir).map((s) => overrides.get(s.id) ?? s)
    },
    status(id: string): ModuleState {
      return (
        overrides.get(id) ??
        baseState(id) ?? {
          id,
          version: '0.0.0',
          status: 'errored',
          requires: [],
          refs: [],
        }
      )
    },
    async install(id: string): Promise<void> {
      const base = baseState(id)
      if (!base) throw new Error(`[module-registry] 未找到模块 ${id}`)
      overrides.set(id, { ...base, status: 'installed' })
    },
    async enable(id: string): Promise<void> {
      const cur = registry.status(id)
      overrides.set(id, { ...cur, status: 'enabled', enabledAt: Date.now() })
      emit('enabled', id)
    },
    async disable(id: string): Promise<void> {
      const cur = registry.status(id)
      overrides.set(id, { ...cur, status: 'disabled' })
      emit('disabled', id)
    },
    async uninstall(id: string): Promise<void> {
      overrides.delete(id)
    },
    on(event: ModuleEvent, handler: (id: string) => void): void {
      const set = listeners.get(event) ?? new Set<(id: string) => void>()
      set.add(handler)
      listeners.set(event, set)
    },
  }

  // 暴露为可选服务（跨插件取用一律判空降级，R4）
  ;(ctx as unknown as Record<string, unknown>).moduleRegistry = registry

  onStart(ctx, () => {
    // Step 2 接入：enable 时经 cordis ctx.plugin() 真正装配 backend.refs 的能力插件
  })

  onStop(ctx, () => {
    overrides.clear()
    listeners.clear()
  })
}

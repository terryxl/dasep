/**
 * 前端 Bundle 装配核心（纯 TS，零 React 依赖）。
 * 供功能模块 frontend/index.ts（defineBundle）与桌面壳（assembleBundles）共享，
 * 也便于 node 环境做链路验证。
 * 对应 docs/dasep/module-plugin-spec.zh.md §7；类型契约见 bundle.types.ts。
 */
import type { Bundle, BundleContext, Command, HomeBlock, MarketContribution, RefSource, Setting, View, Workspace } from './bundle.types.ts'

export type EventHandler = (payload: unknown) => void

export interface AssemblyFailure {
  bundleId: string
  reason: string
}

/** 前端注册表：持有 bundle 定义 + 装配产物（workspaces/views/commands）+ 事件。 */
export class BundleRegistry {
  private _bundles = new Map<string, Bundle>()
  private _workspaces = new Map<string, Workspace>()
  private _views = new Map<string, View>()
  private _commands = new Map<string, Command>()
  private _settings = new Map<string, Setting>()
  private _refSources = new Map<string, RefSource>()
  private _homeBlocks = new Map<string, HomeBlock>()
  private _markets = new Map<string, MarketContribution>()
  private _listeners = new Map<string, Set<EventHandler>>()

  has(id: string): boolean {
    return this._bundles.has(id)
  }

  registerBundle(b: Bundle): void {
    const existing = this._bundles.get(b.id)
    if (existing) {
      // 幂等：defineBundle 声明时已注册，assembleBundles 传入同一对象引用 → 跳过；
      // 真实重复（不同对象同 id）仍报错。
      if (existing === b) return
      throw new Error(`重复 bundle id: ${b.id}`)
    }
    this._bundles.set(b.id, b)
  }

  listBundles(): Bundle[] {
    return [...this._bundles.values()]
  }

  getBundle(id: string): Bundle | undefined {
    return this._bundles.get(id)
  }

  createContext(_bundleId: string): BundleContext {
    return {
      registerWorkspace: (w: Workspace) => {
        this._workspaces.set(w.id, w)
      },
      registerView: (v: View) => {
        this._views.set(v.id, v)
      },
      registerCommand: (c: Command) => {
        this._commands.set(c.id, c)
      },
      registerSetting: (s: Setting) => {
        this._settings.set(s.id, s)
      },
      registerRefSource: (s: RefSource) => {
        this._refSources.set(s.id, s)
      },
      registerHomeBlock: (b: HomeBlock) => {
        this._homeBlocks.set(b.id, b)
      },
      registerMarket: (m: MarketContribution) => {
        this._markets.set(m.id, m)
      },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        const set = this._listeners.get(event) ?? new Set<EventHandler>()
        set.add(handler as EventHandler)
        this._listeners.set(event, set)
      },
    }
  }

  workspaces(): Workspace[] {
    return [...this._workspaces.values()]
  }

  views(): View[] {
    return [...this._views.values()]
  }

  commands(): Command[] {
    return [...this._commands.values()]
  }

  settings(): Setting[] {
    return [...this._settings.values()]
  }

  refSources(): RefSource[] {
    return [...this._refSources.values()]
  }

  /** 首页桌面块，按 `order` 升序（缺省保持注册序，稳定排序）。 */
  homeBlocks(): HomeBlock[] {
    return [...this._homeBlocks.values()].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity))
  }

  /** 模块插件注册的市场 tab（壳市场页动态渲染用；固定 3 tab 之外的扩展）。 */
  markets(): MarketContribution[] {
    return [...this._markets.values()]
  }

  emit(event: string, payload: unknown): void {
    this._listeners.get(event)?.forEach((h) => h(payload))
  }

  resetArtifacts(): void {
    this._workspaces.clear()
    this._views.clear()
    this._commands.clear()
    this._settings.clear()
    this._refSources.clear()
    this._homeBlocks.clear()
    this._markets.clear()
    this._listeners.clear()
  }
}

/** 全局单例注册表（装配产物）。 */
export const registry = new BundleRegistry()

/** 功能模块 frontend/index.ts 调用：声明一个 bundle（重复 id 抛错）。 */
export function defineBundle(b: Bundle): Bundle {
  registry.registerBundle(b)
  return b
}

export interface AssembleResult {
  ok: boolean
  /** 激活成功的 bundle id，按依赖序 */
  order: string[]
  failures: AssemblyFailure[]
}

/**
 * 装配器：输入顶层 bundle 清单（其 requires 亦纳入装配）。
 * 1) 校验重复 id / requires 依赖缺失；2) 拓扑排序（被依赖者在前）；3) 逐个 activate。
 * 单 bundle 失败记录但不中断其余。纯逻辑，不依赖 React。
 */
export function assembleBundles(input: Bundle[]): AssembleResult {
  registry.resetArtifacts()
  const failures: AssemblyFailure[] = []
  const seen = new Set<string>()

  for (const b of input) {
    if (seen.has(b.id)) {
      failures.push({ bundleId: b.id, reason: '重复 id' })
      continue
    }
    seen.add(b.id)
    try {
      registry.registerBundle(b)
    } catch (e) {
      failures.push({ bundleId: b.id, reason: `注册失败: ${String(e)}` })
    }
  }

  for (const b of input) {
    for (const dep of b.requires ?? []) {
      if (!registry.has(dep)) {
        failures.push({ bundleId: b.id, reason: `缺少依赖 ${dep}` })
      }
    }
  }

  const visited = new Set<string>()
  const order: string[] = []
  const visit = (id: string): void => {
    if (visited.has(id)) return
    visited.add(id)
    const b = registry.getBundle(id)
    for (const dep of b?.requires ?? []) visit(dep)
    order.push(id)
  }
  input.forEach((b) => visit(b.id))

  const activated: string[] = []
  for (const id of order) {
    const b = registry.getBundle(id)
    if (!b) continue
    try {
      b.activate?.(registry.createContext(id))
      activated.push(id)
    } catch (e) {
      failures.push({ bundleId: id, reason: `activate 失败: ${String(e)}` })
    }
  }

  return { ok: failures.length === 0, order: activated, failures }
}

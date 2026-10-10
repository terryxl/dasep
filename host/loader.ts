import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DasepContext, ILogSink, ILogger, ILoggerErrorEvent } from 'dasep-common'
import { errText, getDefaultLogger } from 'dasep-common'
import { createPluginLogger } from '../dasep-storage/src/log/factory.ts'

/**
 * host —— dasep.patch.yml 插件加载器（非插件层）。
 *
 * 桌面版启动时按 `dasep.patch.yml`（插件加载清单）把 36 个 dasep 插件动态 import 并
 * 挂到 cordis ctx。格式与 cordis 插件一致（模块导出 `name` + `apply(ctx, config)`），
 * 挂载走 `ctx.plugin(mod, config)`。
 *
 * ## 为什么自己写解析而不是 cordis Loader
 *
 * DSH 用 `@deepseek-ai/cordis-plugin-loader` 读它自己的配置文件；dasep.patch.yml 是
 * dasep 自定义格式（`- insert:` 块 + `id/name` 行），且仓库根无 yaml 依赖——格式固定，
 * 用 mini 解析器零依赖最稳（`parsePluginManifest` 可单测）。
 *
 * ## 入口解析：dist 优先、src 回退
 *
 * 插件 name 是相对仓库根的目录（如 `./dasep-plugins/foundation/dasep-manager`）。ESM 不能
 * import 目录，所以先试 `<name>/dist/index.js`（`build:dasep` 编译产物，生产路径），
 * 无则回退 `<name>/src/index.ts`（开发源，node 22 strip-types 可直接 import）。
 *
 * ## 只挂载不 start
 *
 * `loadPlugins` 只做「解析 → import → `ctx.plugin` 挂载」，不调用 `ctx.start()`——挂载
 * 后插件 `apply` 已执行，但 `onStart`（`ready` 事件）回调要等宿主 `ctx.start()` 才跑
 * （如 dasep-manager 在 onStart 才装配 `ctx.dasepFacade`）。start 时机归宿主。
 *
 * ## 日志
 *
 * 每个插件的挂载结果（成功 debug / 失败 error 带 stack）都落 app.log，scope=`dasep-loader`。
 * 失败不静默：既进返回结果（宿主可展示），也进日志（排障可检索）。
 */

/** dasep.patch.yml 里的一条插件行。 */
export interface PluginRow {
    id: string
    name: string
}

/**
 * 解析 dasep.patch.yml 文本 → 插件清单。
 * 容错：跳过注释与空行；不匹配 `- id:` / `name:` 的行忽略。
 * 格式：
 * ```
 * - insert:
 *     - id: dasep-manager
 *       name: './dasep-plugins/foundation/dasep-manager'
 * ```
 */
export function parsePluginManifest(text: string): PluginRow[] {
    const out: PluginRow[] = []
    let pendingId: string | undefined
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#')) continue
        const idMatch = line.match(/^- id:\s*(\S+)/)
        if (idMatch) {
            pendingId = idMatch[1]
            continue
        }
        const nameMatch = line.match(/^name:\s*['"]?([^'"]+)['"]?\s*$/)
        if (nameMatch && pendingId) {
            out.push({ id: pendingId, name: nameMatch[1] })
            pendingId = undefined
        }
    }
    return out
}

/** 插件入口解析结果。 */
export interface PluginEntry {
    /** 可直接 import 的 specifier（file:// URL） */
    specifier: string
    /** 命中的入口：编译产物 dist / 开发源 src */
    entry: 'dist' | 'src'
}

/** 按 name（相对仓库根目录）解析插件入口：dist 优先、src 回退。不存在返回 undefined。 */
export function resolvePluginEntry(root: string, name: string): PluginEntry | undefined {
    const base = join(root, name)
    const dist = join(base, 'dist', 'index.js')
    if (existsSync(dist)) return { specifier: pathToFileURL(dist).href, entry: 'dist' }
    const src = join(base, 'src', 'index.ts')
    if (existsSync(src)) return { specifier: pathToFileURL(src).href, entry: 'src' }
    return undefined
}

/** 单个插件的加载结果。 */
export interface LoadedPlugin {
    id: string
    name: string
    entry?: 'dist' | 'src'
    ok: boolean
    error?: unknown
}

export interface LoadPluginsOptions {
    /** 仓库根（默认 `process.cwd()`），用于解析 name 相对路径与读 dasep.patch.yml */
    root?: string
    /** manifest 文本；缺省读 `<root>/dasep.patch.yml` */
    manifest?: string
    /** 每插件 config 覆盖（键为插件 id） */
    configs?: Record<string, Record<string, unknown>>
    /**
     * 全局日志 sink（来自 `setupHostLogging`）。提供则加载每个插件时，在**该插件的
     * ctx 作用域**注入 `ctx.dasepLogger = createPluginLogger(logStore, pluginId)`
     * （log.zh.md §3）。不提供则插件的 `ctx.dasepLogger` 保持 undefined（静默跳过）。
     */
    logStore?: ILogSink
    /**
     * error 级钩子（ErrorReporter 代理，透传 createPluginLogger onError；见 log/logger.ts）。
     * 提供则注入每个插件的 `ctx.dasepLogger` 时一并挂上；不提供则插件 logger 不触发错误收口。
     */
    onError?: (event: ILoggerErrorEvent) => void
    /** 加载器自身日志器（缺省取进程级默认 logger，scope=dasep-loader）。 */
    logger?: ILogger
}

/**
 * 在插件子 ctx 注入 dasepLogger（scope=pluginId，log.zh.md §3）。导出供单测与宿主复用。
 * `logStore` 缺省（undefined）时保持 `ctx.dasepLogger` 原状（插件日志静默跳过，不伪造）。
 */
export function injectPluginLogger(
    childCtx: DasepContext,
    logStore: ILogSink | undefined,
    pluginId: string,
    opts?: { onError?: (event: ILoggerErrorEvent) => void },
): void {
    if (logStore) childCtx.dasepLogger = createPluginLogger(logStore, pluginId, opts)
}

/**
 * 解析 dasep.patch.yml → 动态 import 全部插件 → 挂到 ctx。
 * 单插件失败不中断：记入对应结果的 `error`，其余继续；返回全部加载结果供宿主登记/展示。
 * 只挂载不 `ctx.start()`（start 时机归宿主）。
 */
export async function loadPlugins(
    ctx: DasepContext,
    opts: LoadPluginsOptions = {},
): Promise<LoadedPlugin[]> {
    const root = opts.root ?? process.cwd()
    const manifest = opts.manifest
        ?? (existsSync(join(root, 'dasep.patch.yml'))
            ? readFileSync(join(root, 'dasep.patch.yml'), 'utf8')
            : '')

    const log = opts.logger ?? getDefaultLogger('dasep-loader')
    const rows = parsePluginManifest(manifest)
    const results: LoadedPlugin[] = []
    log.info(`开始加载 dasep 插件清单（${rows.length} 条）`, { root })

    for (const row of rows) {
        const entry = resolvePluginEntry(root, row.name)
        if (!entry) {
            const error = new Error(`插件入口不存在: ${row.name}（dist 与 src 均无）`)
            results.push({ id: row.id, name: row.name, ok: false, error })
            log.error(`插件入口不存在：${row.id}（${row.name}）`, { stack: error.stack })
            continue
        }
        try {
            const mod = await import(entry.specifier)
            if (typeof mod?.apply !== 'function') {
                throw new Error(`插件模块无 apply 导出: ${entry.specifier}`)
            }
            // 包装 apply：在插件子 ctx 作用域注入 dasepLogger（scope=pluginId），再调原始 apply。
            // 不直接传原始 apply——宿主无法在 ctx.plugin 后拿到插件子 ctx，只能在 apply 内注入。
            const innerApply = mod.apply
            const plugin = {
                name: row.id,
                apply: async (childCtx: DasepContext, cfg: unknown) => {
                    injectPluginLogger(childCtx, opts.logStore, row.id, { onError: opts.onError })
                    return innerApply.call(childCtx, childCtx, cfg)
                },
            }
            const config = opts.configs?.[row.id]
            // ctx 运行时是 cordis Context（DSH 注入），具备 plugin 挂载能力；DasepContext 是
            // 纯数据契约不含该方法，这里用结构化断言仅取 plugin 面，不改变契约。
            const mountable = ctx as unknown as {
                plugin: (mod: { name: string; apply: (child: DasepContext, cfg: unknown) => unknown }, cfg?: unknown) => unknown
            }
            await mountable.plugin(plugin, config)
            results.push({ id: row.id, name: row.name, entry: entry.entry, ok: true })
            log.debug(`插件已挂载：${row.id}`, { entry: entry.entry })
        } catch (error) {
            results.push({ id: row.id, name: row.name, entry: entry.entry, ok: false, error })
            // 挂载失败必须留痕（含 stack）：这是「插件静默不生效」最常见的排查入口
            log.error(`插件挂载失败：${row.id}（${row.name}）`, { entry: entry.entry, stack: errText(error) })
        }
    }

    log.info(`dasep 插件清单加载完成（成功 ${results.filter(r => r.ok).length} / 失败 ${results.filter(r => !r.ok).length}）`)
    return results
}

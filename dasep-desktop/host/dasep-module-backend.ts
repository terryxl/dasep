/**
 * dasep-module-backend —— 功能模块 backend 的运行时装配器（DSH 进程侧，cordis 插件）。
 *
 * 与前端装配同源：读取仓库根 `dasep.modules.yml`（唯一的启用清单）。**只要清单里配了
 * `- id:`，就前后端一起注入**——前端由 vite 插件推导产物注入，本插件把对应模块的
 * backend（plugin.manifest.yml 的 backend.entry）import 进 DSH 进程并 apply(ctx)，
 * 挂出该模块的 `/api/<channel>/*` RPC 路由（经 registerModuleChannel）。清单里没有的模块，
 * backend 一律不加载。
 *
 * 生命周期时序（关键）：模块 backend 的 apply 是 async（要 await 开库/建表），cordis 的
 * activeScope 在 await 后不可靠，**不能**在 backend apply 里调 ctx.effect。因此：
 *  - 模块 backend 约定 apply(ctx) **返回 disposer**（卸路由 + 关连接）；
 *  - 本装配器在 **sync apply 段**用 ctx.effect 注册一个清理函数（闭包读后台填充的
 *    disposers map），由后台异步 bootstrap 逐个 import 并收集各模块的 disposer；
 *  - 进程关闭 / 插件卸载时，effect 清理统一调用各 disposer。
 *
 * 放置：dasep-desktop/host/（与 dasep-tools / dasep-workspaces 同形态），在
 * dasep-desktop/host/dasep-frontend.patch.yml 的 insert 块追加装配（挂 DSH 进程）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// host/*.ts 由 DSH 以 file:// 直接加载，且本目录不参与包名解析 —— 与 dasep-tools 同约定，
// import dasep 库统一走相对 dist 路径（编译产物），运行时 / 类型检查一致可解析。
import { getDefaultLogger, type ILogger, type DasepCommandService } from '@dasep-ai/common'
import type { ModuleRpcContext, DasepSessionPurgePort } from '@dasep-ai/core'
// 会话落盘清理桥的进程内单例（dasep-session-delete 注册；模块删除级联用它清 DSH 会话）。
import { getSessionPurge } from './dasep-session-purge-bridge.ts'

export const name = 'dasep-module-backend'

// 必须声明 inject：cordis 在「未声明的服务属性」访问时直接抛错（cannot get property X
// without inject）。装配器要把 ctx 传给各模块 backend 的 apply，backend 用 ctx.webServer/
// ctx.connection 挂路由，用 ctx.tools 注册 DSH Agent 工具面（模块 backend 的
// registerConnectorTools 依赖 ctx.tools，见 dasep-business/backend/src/index.ts），
// 故本插件必须显式声明这三个服务（与 dasep-tools/cloud 同款）。
export const inject = ['webServer', 'connection', 'tools', 'llm']

/** 仓库根：本文件位于 <root>/dasep-desktop/host/dasep-module-backend.ts。 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MODULES_YML = join(ROOT, 'dasep.modules.yml')
const MODULES_DIR = join(ROOT, 'dasep-modules')

const log = (): ILogger => getDefaultLogger('dasep-module-backend')

/** 读取 dasep.modules.yml 启用的模块 id（与前端 vite 插件同一解析：`- id: <x>`）。
 * 只认列表项行（`- id:`），跳过注释行（`#`）——manifest 里注释可能含 `- id:` 字样，
 * 不能误当模块 id。 */
function readEnabledIds(): string[] {
  if (!existsSync(MODULES_YML)) return []
  return readFileSync(MODULES_YML, 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => /^\s*-\s+id:\s*(\S+)/.exec(l)?.[1])
    .filter((x): x is string => Boolean(x))
}

/**
 * 解析某模块 backend 的**运行时装配信息**。
 * 产物路径**不写死**——由 plugin.manifest.yml 的 backend 块显式声明（与 frontend.dist/entry
 * 对称）：`dist` 产物目录 + `entryFile` 入口文件名，装配器只读取、按 `<dist>/<entryFile>` 拼
 * 加载路径。`runtime` 声明运行时：`nodejs` 走 import 编译产物并 apply(ctx)；其他运行时
 * （python 等 sidecar）由各自装配器处理，本装配器跳过。
 */
function readBackendEntry(slug: string): { path: string; runtime: string; moduleName: string } | null {
  const mf = join(MODULES_DIR, slug, 'plugin.manifest.yml')
  if (!existsSync(mf)) return null
  const text = readFileSync(mf, 'utf8')
  // 截取 backend: 块：到下一个「行首无缩进的顶层键」（如 frontend:）。不能用 `(?=…|$)` 的 `$`
  // 作前瞻——非贪婪会停在 backend: 后的第一个行尾，截不到块内字段。
  const block = /^backend:([\s\S]*?)(?=^[A-Za-z][A-Za-z0-9_-]*:)/m.exec(text)?.[1]
  if (!block) return null
  const dist = /^\s+dist:\s*(\S+)/m.exec(block)?.[1]
  const entryFile = /^\s+entryFile:\s*(\S+)/m.exec(block)?.[1]
  const runtime = /^\s+runtime:\s*(\S+)/m.exec(block)?.[1] ?? 'nodejs'
  if (!dist || !entryFile) return null
  // 模块展示名：manifest 顶层的 `name:`（行首无缩进，块内缩进的 name:/命令字段不会误匹配）；
  // 未设置回退模块 id。前端 / 菜单的分节标题用它（「动态获取 manifest 的 name」）。
  const name = /^name:\s*(\S[^\r\n]*)/m.exec(text)?.[1]?.trim()
  return { path: join(MODULES_DIR, slug, dist, entryFile), runtime, moduleName: name ? name : slug }
}

export function apply(ctx: unknown): void {
  // cordis 惰性代理 ctx；本插件已 inject webServer/connection，sync 段访问合法。
  const c = ctx as ModuleRpcContext & {
    effect(fn: () => () => void, label?: string): void
  }
  /** slug → 模块 backend disposer（后台异步填充，close 时统一调用）。 */
  const disposers = new Map<string, () => Promise<void>>()

  // ★ 关键：在 sync 段（activeScope 可靠、且已 inject webServer/connection）抓取服务引用，
  // 构造**普通对象 ctx** 传给 backend 的 apply。cordis 的 ctx 是惰性代理，属性访问受 inject
  // 检查（`vendor/cordis/src/reflect.ts`）；backend 在 async bootstrap（await import 之后）里
  // 被调用，activeScope 不可靠，直接传 cordis ctx 会在 backend 访问 ctx.webServer 时抛
  // `cannot get property "webServer" without inject`。普通对象无代理、无此检查，彻底不依赖
  // activeScope 时序。

  // 递进读法取 cordis 服务（同 dasep-meta / dasep-models 的 llmService）：惰性代理下属性
  // 直读未 inject 必抛，所以按 get → 穿透隔离域 get(false) → root.get → 属性直读 的顺序试，
  // 每步带 validate 校验；全部落空返回 undefined（不抛：模块不该被可选服务拖垮）。
  const root = (c as unknown as { root?: { get?: (name: string, strict?: boolean) => unknown } }).root
  const resolveService = <T>(name: string, validate: (v: unknown) => v is T): T | undefined => {
    const reads: (() => unknown)[] = [
      () => (c as unknown as { get?: (name: string, strict?: boolean) => unknown }).get?.(name),
      () => (c as unknown as { get?: (name: string, strict?: boolean) => unknown }).get?.(name, false),
      () => root?.get?.(name),
      () => (c as unknown as Record<string, unknown>)[name],
    ]
    for (const read of reads) {
      try {
        const value = read()
        if (validate(value)) return value
      } catch {
        // 该策略不可用（未 inject / 跨隔离域）——递进里的预期失败，静默试下一条。
      }
    }
    return undefined
  }

  const backendCtx: ModuleRpcContext & { tools?: unknown; dasepCommands?: DasepCommandService; llm?: unknown; dasepModels?: unknown; agentDefaultModel?: unknown; sessions?: unknown; sessionController?: unknown } = {
    webServer: c.webServer,
    connection: c.connection,
    tools: resolveService('tools', (v): v is object => v !== null && typeof v === 'object'),
    // DSH 会话服务（官方 cordis 服务，递进读取）：供模块 backend 复用做员工会话装配与
    // chat/send（session/prompt）。窄化契约见 dasep-employee backend 的 SessionsServiceNarrow；
    // 拿不到缺省为 undefined，模块判空降级（chat/open 报「DSH 会话服务未装配」）。
    sessions: resolveService('sessions', (v): v is object => v !== null && typeof v === 'object'),
    // DSH 会话控制器（Host API，namespace 'session'：session/create | prompt | selectModel）——
    // 这是员工会话装配真正依赖的服务，与上面的 `sessions`（core SessionStore，签名不同）
    // **不是同一个**。数字员工 chat/open、chat/send、任务会话全部走它。
    //
    // ★ 惰性 getter（每次访问重新解析），**不能**在 sync 段一次性取值：
    // session-controller 插件的 `static inject` 有 11 个服务（typert / workspaceRegistry /
    // sessionQuery / sessionProjections…），属典型「晚到服务」——很可能晚于本插件的 sync
    // 段才就绪。而 backendCtx 是**普通对象**（见上，为绕开 cordis inject 检查），不会随
    // cordis 更新：一次性取值若落空就永远落空，模块侧恒报「DSH 会话服务未装配」。
    // 改成 getter 后，模块 backend 在 async apply / 每次 RPC 调用时才解析，那时服务通常
    // 已就绪。fail-open：读不到返回 undefined，模块侧判空降级，不阻断其余模块装配。
    get sessionController(): unknown {
      return resolveService('sessionController', (v): v is { create?: unknown } =>
        v !== null && typeof v === 'object' && typeof (v as { create?: unknown }).create === 'function')
    },
    /**
     * 会话落盘数据清理桥（我们自己的 `dasep-session-delete` 插件 provide 的 cordis 服务）。
     *
     * 用途：模块删除业务实体（员工/群/任务）时，把该实体名下的 DSH 会话一并真删
     * （归档 → 删 jsonl → 清投影缓存 → 清 meta → 落墓碑），否则「员工删了、聊天还在」。
     * 同样用惰性 getter：dasep-session-delete 与本插件的装配顺序不保证，sync 段一次性取值
     * 若落空就永远落空。fail-open：拿不到 → 模块侧记日志、只删业务行。
     */
    get dasepSessionPurge(): DasepSessionPurgePort | undefined {
      // 主通道：进程内单例（dasep-session-delete apply 时注册，与作用域/时序无关）。
      // 兜底：cordis 服务（若将来换成 provide 注册方式，这里仍能取到）。
      return getSessionPurge() ?? resolveService('dasepSessionPurge', (v): v is DasepSessionPurgePort =>
        v !== null && typeof v === 'object' && typeof (v as { purgeSessions?: unknown }).purgeSessions === 'function')
    },
    // DSH llm 服务（官方 cordis 服务，递进读取）：供模块 backend 复用做 LLM 调用（如结构化抽取）。
    llm: resolveService('llm', (v): v is { stream?: unknown } =>
      v !== null && typeof v === 'object' && typeof (v as { stream?: unknown }).stream === 'function'),
  }
  // 透传已装配的命令注册表，让模块 backend 能在 apply 里 `dasepCommands.register()` 自己的
  // slash 命令（如 /视频下载）。递进读取；拿不到则缺省为 undefined，模块侧自行判空，不阻断装配。
  backendCtx.dasepCommands = resolveService('dasepCommands', (v): v is DasepCommandService =>
    v !== null && typeof v === 'object')

  // DasepModelRegistry（模型权威副本，DSH 进程侧）——供模块后端取默认 LLM provider/model
  //（如自动化翻译）。递进读取；拿不到缺省为 undefined，模块判空降级。
  backendCtx.dasepModels = resolveService('dasepModels', (v): v is object => v !== null && typeof v === 'object')

  // DSH 默认模型选择（`agentDefaultModel.currentSelection()`，settings 驱动、与聊天同源）——
  // 供模块后端取默认 LLM provider/model（如自动化翻译/执行，与聊天使用同一模型）。
  // 递进读取；拿不到缺省为 undefined，模块判空降级。
  backendCtx.agentDefaultModel = resolveService('agentDefaultModel', (v): v is { currentSelection?: unknown } =>
    v !== null && typeof v === 'object')

  // sync 段注册清理（activeScope 可靠），闭包读后台填充的 disposers。
  c.effect(
    () => () => {
      for (const d of disposers.values()) void d()
      disposers.clear()
    },
    'dasep-module-backend cleanup',
  )

  // 装配诊断：llm / dasepModels / agentDefaultModel 取到与否（自动化翻译/执行依赖它们）。
  // 重启后从日志核验根因：取不到 → 模块 backend 的模型调用将报「模型服务不可用」。
  log().info('[module-backend] 服务透传快照：' +
    `llm=${backendCtx.llm ? 'ok' : 'MISSING'}, dasepModels=${backendCtx.dasepModels ? 'ok' : 'MISSING'}, ` +
    `agentDefaultModel=${backendCtx.agentDefaultModel ? 'ok' : 'MISSING'}, ` +
    `sessions=${backendCtx.sessions ? 'ok' : 'MISSING'}, ` +
    `sessionController=${backendCtx.sessionController ? 'ok' : 'MISSING'}, ` +
    `dasepSessionPurge=${backendCtx.dasepSessionPurge ? 'ok' : 'MISSING'}, ` +
    `dasepCommands=${backendCtx.dasepCommands ? 'ok' : 'MISSING'}`)

  // 后台异步装配：读启用清单 → import 各模块 backend → apply → 收集 disposer。
  // 不阻塞插件装载；装配失败只记日志，不影响其余模块与壳。
  void (async () => {
    const ids = readEnabledIds()
    for (const id of ids) {
      const slug = id.replace('.', '-')
      const info = readBackendEntry(slug)
      if (!info) {
        log().warn(`[module-backend] ${id} 未声明 backend（需 dist/entryFile），跳过后端装配`, { id, slug })
        continue
      }
      // 仅处理 nodejs 运行时：import 编译产物 + apply(ctx)。其他运行时（python 等
      // sidecar）由各自的装配器负责，这里不尝试加载。
      if (info.runtime !== 'nodejs') {
        log().info(`[module-backend] ${id} backend runtime=${info.runtime}，交由对应 sidecar 装配器处理`, {
          id,
          slug,
          runtime: info.runtime,
        })
        continue
      }
      if (!existsSync(info.path)) {
        log().warn(`[module-backend] ${id} 后端产物缺失，跳过（先构建 backend）：${info.path}`, {
          id,
          entry: info.path,
        })
        continue
      }
      try {
        const mod: { apply?: (mctx: ModuleRpcContext) => Promise<(() => Promise<void>) | void> } =
          await import(pathToFileURL(info.path).href)
        if (typeof mod.apply !== 'function') {
          log().warn(`[module-backend] ${id} backend 未导出 apply，跳过`, { id })
          continue
        }
        const dispose = await mod.apply(backendCtx)
        if (typeof dispose === 'function') disposers.set(slug, dispose)
        // 动态注入模块展示名：把 manifest 的 name 回填到该模块刚注册的命令上（按
        // pluginId === 模块 id 匹配），前端 / 菜单据此把「命令」分节显示为模块名；
        // 模块代码零改动（video-hub 等只管注册命令，不用自己读 manifest）。
        // 未匹配/未回填的命令保持缺省 —— 前端兜底显示「来自自定义模块」。
        if (backendCtx.dasepCommands) {
          for (const d of backendCtx.dasepCommands.list()) {
            if (d.pluginId === id && d.moduleName === undefined) {
              ;(d as { moduleName?: string }).moduleName = info.moduleName
            }
          }
        }
        log().info(`[module-backend] 模块后端已装配：${id}（产物=${info.path}，展示名=${info.moduleName}）`, { id, slug, entry: info.path })
      } catch (error) {
        log().error(`[module-backend] 模块后端装配失败：${id}`, {
          id,
          slug,
          entry: info.path,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  })()
}

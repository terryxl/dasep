/**
 * dasep-frontend —— DASEP Desktop 的前端托管插件（cordis 插件）。
 *
 * 职责：在 DSH webserver 上占住 **fallback 座位**（与官方 web-app 的
 * frontend-static 同款机制），把我们的 SPA dist（dasep-desktop/dist）作为
 * DSH 首页 `/` 同源托管；index 响应先过 `connection.authorizeIndex`
 * （token→cookie 铸造点，鉴权零代码），静态资源直出。
 *
 * 实现参考（只读，未改动 vendor）：
 * - vendor/deepseek-harness/packages/host/frontend-static/src/index.ts
 *   （serveStatic 逻辑按标准复刻；本插件不 import 任何 @deepseek-ai 运行时包，
 *   只依赖 node 标准库 + ctx 服务，故可被 DSH loader 以任意路径加载）
 *
 * 用法（经 overlay patch 插入，见 dasep-frontend.patch.yml）：
 *   config: { distIndex: '<绝对路径>/dist/index.html' }
 */

import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

export const name = 'dasep-frontend'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-frontend.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底）。 */
const log = () => getDefaultLogger('dasep-frontend')

/**
 * 依赖 DSH 的两个宿主服务：webserver（HTTP）+ connection（鉴权）。
 * **注意**：cordis `inject` 依赖名是 DSH **官方注册名**（vendor 契约，不可改）；
 * 代码内统一以 `dasepWebServer` / `dasepConnection` 别名引用（见 apply）。
 */
export const inject = ['webServer', 'connection']

export interface Config {
  /** dist 内 index.html 的绝对路径（dist 根 = dirname(distIndex)）。 */
  distIndex: string
}

const HTML_MIME = 'text/html; charset=utf-8'

const MIME: Record<string, string> = {
  '.html': HTML_MIME,
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.gz': 'application/gzip',
}

const STATIC_MISS_CODES: ReadonlySet<string | undefined> = new Set([
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
])

/** 把 dist 内一个 pathname 解析为磁盘目标；越界（路径遍历）返回 null。 */
function resolveTarget(distRoot: string, pathname: string): string | null {
  const target = resolve(normalize(join(distRoot, pathname)))
  if (target !== distRoot && !target.startsWith(distRoot + sep)) return null
  return target
}

/**
 * 挂载插件：占 fallback 座位，服务我们的 dist。
 * - `/` 与 `/index.html`：authorizeIndex（token→cookie）→ renderIndex（注入）+ `<base href="./">`
 * - 其余路径：从 dist 根直出静态文件（未知扩展 octet-stream；**缺失/目录等静默 404**，
 *   仅按 debug 级留痕（默认不可见，避免 favicon 每次请求刷屏）；
 *   仅 index.html 自身读不到才记 error；非 GET/HEAD 405）
 */
export function apply(ctx: unknown, config: Config): void {
  // 与 cordis 的 Context 类型脱钩：只用运行时存在的服务字段。
  // 统一命名：cordis 注入的是 DSH 官方注册名 webServer/connection（vendor 契约，运行时只认
  // 这些名字），取用后立即别名 dasepWebServer / dasepConnection，之后代码统一 dasep 前缀引用。
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    get(name: string): unknown
    webServer: {
      renderIndex(html: string): string
      port: number
      registerFallback(handler: (req: unknown, res: unknown) => Promise<void>): () => void
    }
    connection: {
      authenticatedUrl(baseUrl: string): string
      authorizeIndex(req: unknown, res: unknown): boolean
    }
  }
  const dasepWebServer = c.webServer
  const dasepConnection = c.connection
  // distIndex 可能以正斜杠配置（如 'E:/...'），Windows 上 join/normalize/resolve
  // 输出反斜杠，直接字符串比较会因分隔符不一致而误判越界 → 先 normalize 统一。
  const distIndex = normalize(config.distIndex)
  const distRoot = dirname(distIndex)

  const renderIndex = async (): Promise<string> => {
    const body = dasepWebServer.renderIndex(await readFile(distIndex, 'utf8'))
    // 与 frontend-static 一致：base 指向 dist 根，保证相对资源引用正确。
    return body.replace(/<head(?:\s[^>]*)?>/i, (open) => `${open}<base href="./">`)
  }

  c.effect(() => dasepWebServer.registerFallback(async (req, res) => {
    const r = req as { method?: string; url?: string }
    if (r.method !== 'GET' && r.method !== 'HEAD') {
      const s = res as { writeHead(code: number): void; end(): void }
      s.writeHead(405)
      s.end()
      return
    }
    const rawPath = new URL(r.url ?? '/', 'http://dsh.invalid').pathname
    const target = resolveTarget(distRoot, decodeURIComponent(rawPath))
    if (target === null) {
      const s = res as { writeHead(code: number): void; end(): void }
      s.writeHead(403)
      s.end()
      return
    }
    const isIndexRequest = target === distRoot || target === distIndex
    try {
      if (isIndexRequest) {
        if (!dasepConnection.authorizeIndex(req, res)) return
        // 先读完 index 再写响应头：readFile 失败时头还没发，catch 才能正常写 404。
        // （旧顺序 writeHead(200) → await renderIndex() 在 dist 未 build 时会抛
        //  ERR_HTTP_HEADERS_SENT，把「前端没 build」变成一个难懂的崩溃。）
        const html = await renderIndex()
        const s = res as { writeHead(code: number, headers?: Record<string, string>): void; end(body?: string): void }
        // **index.html 一律不缓存**：它引用的是带 hash 的资源名，一旦被 WebView/浏览器
        // 缓存住，就会出现「dist 已经重建、壳里跑的还是旧包」这种最难查的现象
        // （典型症状：改了前端、刷新没变化，甚至点外链毫无反应 —— 旧包里根本没有新逻辑）。
        s.writeHead(200, { 'content-type': HTML_MIME, 'cache-control': 'no-store, must-revalidate' })
        s.end(html)
      } else {
        const body = await readFile(target)
        const type = MIME[extname(target)] ?? 'application/octet-stream'
        // 只有**带 hash 的产物**可以长缓存（文件名变了自然失效）；模块入口 / 配置 json
        // 这类固定名文件必须每次校验，否则换了模块产物前端还是拿旧的。
        const hashed = /[.-][A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|svg)$/i.test(target)
        const s = res as { writeHead(code: number, headers?: Record<string, string>): void; end(body: Buffer): void }
        s.writeHead(200, {
          'content-type': type,
          'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
        })
        s.end(body)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const isStaticMiss = code !== undefined && STATIC_MISS_CODES.has(code)
      // 静态资源缺失（/favicon.ico、SPA 未导出的深层路径、目录被当文件取等）是**预期路径**，
      // 不是异常：静默 404，只按 debug 级留痕 —— 默认 info 阈值下不落盘，
      // 否则浏览器每次请求 favicon 都刷一条 ENOENT（排查时把 level 调到 debug 即可见）。
      if (isStaticMiss && !isIndexRequest) {
        log().debug('静态资源缺失（预期路径，已 404）', {
          where: `${WHERE.file}#apply.fallback()`,
          path: r.url ?? '/',
          target,
          errno: code,
          message: error instanceof Error ? error.message : String(error),
        })
        const s = res as { writeHead(code: number): void; end(): void }
        s.writeHead(404)
        s.end()
        return
      }
      // 走到这里才是真问题：index.html 自身读不到（dist 未 build）、权限错误等。
      // 落 error 级（带调用栈 + 目标路径）后，缺失类仍按 404 收尾，其余上抛。
      logCatch(log(), { ...WHERE, fn: 'apply.fallback' }, error, {
        path: r.url ?? '/',
        target,
        distRoot,
        distIndex,
        isIndexRequest,
        errno: code,
      })
      if (isStaticMiss) {
        const s = res as { writeHead(code: number): void; end(): void }
        s.writeHead(404)
        s.end()
        return
      }
      throw error
    }
  }), 'dasep-frontend: fallback seat')

  // 自定义 profile 没有 web-runtime（官方 web 包的 URL 打印行），token 只在内存、
  // 唯一出口是 connection.authenticatedUrl —— 这里在 Loader 树挂完后打印首页 URL，
  // 与官方 web-app 的 announceReady 同语义（supervisor/用户凭这行打开页面并完成
  // token→cookie 交换）。读行即可，勿自行拼 token。
  //
  // ⚠️ 这行**必须**走 stdout 且保持 `dasep-frontend: <url>` 形态，不能改成 logger：
  // scripts/dev-all.js 的 onLine 从 **stdout** 里抓 `token=` 写入 ~/.dasep/dsh/last-url.txt，
  // Vite 代理与桌面壳据此判定 DSH 就绪；改走日志通道会让 URL 抓不到 → 整条启动链断。
  const announce = (): void => {
    const url = dasepConnection.authenticatedUrl(`http://127.0.0.1:${String(dasepWebServer.port)}`)
    console.log(`dasep-frontend: ${url}`)
  }
  // 立即打印首页 URL：token 全进程有效，无需等 loader 完全 settle。
  // DSH 在 Windows 上因 resolver 的 realpathSync 极慢（pnpm 巨量包 + tsx 即时转译），
  // 若等 boot 全就绪再 announce，要十几分钟甚至看似卡死，dev-all / 代理迟迟拿不到 token。
  // 白名单：输出仍走 stdout、保持 `dasep-frontend: <url>` 形态（见文件顶部硬约束）。
  announce()
  const dasepLoader = c.get('loader') as { await(): Promise<unknown> } | undefined
  const settled = dasepLoader?.await()
  // loader 之后若 settle 再补打一次（幂等，兼容 dev-all 旧捕获逻辑）。
  if (settled !== undefined) void settled.then(announce)
}

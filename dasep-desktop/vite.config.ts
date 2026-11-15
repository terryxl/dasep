import { defineConfig, type Plugin, type Logger, createLogger } from "vite";
import react from "@vitejs/plugin-react";
import os from "node:os";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import net from "node:net";
// 壳自身装配骨架（非模块产物名约定；产物名 / 技术栈由各模块 plugin.manifest.yml 声明，壳只读取）。
// 这样「约定」回到模块自身 —— 某模块改用 Vue / 其他语言、产物不叫 index.js，只需在自己的 manifest 改，
// 壳与 build 脚本无需改动，也不会假设所有模块都是 react。
const MODULES_YML = "dasep.modules.yml"; // 启用清单文件名（仓库根下）
const MODULES_DIR = "dasep-modules"; // 模块根目录（仓库根下）
const COMMAND_YML = "dasep.command.yml"; // 斜杠命令显示配置（仓库根下）
const MODULES_OUTPUT_DIR = "modules"; // 生产：模块产物被递归拷进壳 dist 的子目录名（也是清单 URL 前缀）

/**
 * 读取某模块的 plugin.manifest.yml，提取 frontend 装配所需字段。
 * 约定全部声明在模块自身的 manifest 里（不写死在壳代码），壳只负责读取。
 * 缺省值保持向后兼容（老 manifest 未写时仍按 react + frontend/dist + index.js 处理）。
 */
function readPluginManifest(ymlPath: string): {
  dist: string;
  entry: string;
  css: string | null;
  framework: string | null;
} | null {
  if (!existsSync(ymlPath)) return null;
  const text = readFileSync(ymlPath, "utf8");
  let inFrontend = false;
  const fe: { dist: string; entry: string; css: string | null; framework: string | null } = {
    dist: "frontend/dist",
    entry: "index.js",
    css: null,
    framework: null,
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0 && /^frontend\s*:/.test(content)) {
      inFrontend = true;
      continue;
    }
    if (indent === 0 && content && !content.startsWith("#")) {
      inFrontend = false;
      continue;
    }
    if (!inFrontend) continue;
    if (indent === 2) {
      if (content.startsWith("dist:")) fe.dist = content.slice(5).trim();
      else if (content.startsWith("entry:")) fe.entry = content.slice(6).trim();
      else if (content.startsWith("css:")) fe.css = content.slice(4).trim();
      else if (content.startsWith("framework:")) fe.framework = content.slice(10).trim();
    }
  }
  return fe;
}

/** 读取启用清单中每个模块声明的 framework（缺省 null 视作 react，向后兼容）。 */
function readEnabledFrameworks(): (string | null)[] {
  const desktopDir = fileURLToPath(new URL(".", import.meta.url));
  const root = join(desktopDir, "..");
  const ymlPath = join(root, MODULES_YML);
  if (!existsSync(ymlPath)) return [];
  const ids = readFileSync(ymlPath, "utf8")
    .split("\n")
    .map((l) => /- id:\s*(\S+)/.exec(l)?.[1])
    .filter((x): x is string => Boolean(x));
  const frameworks: (string | null)[] = [];
  for (const id of ids) {
    const slug = id.replace(".", "-");
    const fe = readPluginManifest(join(root, MODULES_DIR, slug, "plugin.manifest.yml"));
    frameworks.push(fe ? fe.framework : null);
  }
  return frameworks;
}

// Tauri 开发环境下由宿主提供的 host（如局域网真机调试）
const host = process.env.TAURI_DEV_HOST;

// dev-all 捕获 DSH 访问地址（http://127.0.0.1:18818/?token=...）的落盘位置
const LAST_URL_FILE = join(os.homedir(), ".dasep", "dsh", "last-url.txt");

/** 读取 dev-all 写入的 DSH 访问地址；无（未启动 dev:all / 纯前端开发）返回 null。 */
function readDshUrl(): string | null {
  try {
    if (!existsSync(LAST_URL_FILE)) return null;
    const s = readFileSync(LAST_URL_FILE, "utf8").trim();
    if (!s.startsWith("http://")) return null;
    return s;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 插件客户端半身（dev 兜底）
// ---------------------------------------------------------------------------
// 壳「插件配置」页的正常数据源是 host 桥 dasep-plugins/clientBundles；但 host/*.ts
// 要重启 DSH 才加载，dev 里刚写完代码时该 RPC 还不存在。这里由 Vite（Node 侧）按
// 同一份 profile manifest 现读，让 dev 无需重启即可预览；生产同源托管没有 Vite，
// 自动回落 host RPC。两边字段契约一致，逻辑同源：host/dasep-plugins.ts#clientBundles。
const PACKAGE_NAME_RE = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i;
const MAX_CLIENT_SOURCE = 2 * 1024 * 1024;

function pluginClientEntryPath(pkg: Record<string, unknown>): string {
  const exportsMap = pkg.exports as Record<string, unknown> | undefined;
  const pick = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value === null || typeof value !== "object") return null;
    const obj = value as Record<string, unknown>;
    for (const key of ["default", "browser", "import", "require"]) {
      const found = pick(obj[key]);
      if (found !== null) return found;
    }
    return null;
  };
  return pick(exportsMap?.["./client"]) ?? "./client.js";
}

function readPluginClientBundles(): Record<string, unknown>[] {
  const home = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim() || join(os.homedir(), ".dasep", "dsh");
  const dir = join(home, "profiles", "dasep");
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    dependencies?: Record<string, unknown>;
    dsh?: { profile?: { bundles?: unknown } };
  };
  const listed = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh!.profile!.bundles : [];
  const dependencies = manifest.dependencies ?? {};
  const out: Record<string, unknown>[] = [];
  for (const raw of listed as unknown[]) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    if (!PACKAGE_NAME_RE.test(name) || !(name in dependencies)) continue;
    const pkgDir = join(dir, "node_modules", name);
    const pkgPath = join(pkgDir, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const decl = (pkg.dsh as Record<string, unknown> | undefined)?.client;
    if (decl === undefined || decl === null || typeof decl !== "object") continue;
    if ((decl as Record<string, unknown>).platform !== "web") continue;
    const entry = pluginClientEntryPath(pkg);
    if (!entry.startsWith("./") || entry.includes("..")) continue;
    const item: Record<string, unknown> = {
      name,
      version: typeof pkg.version === "string" ? pkg.version : "",
      description: typeof pkg.description === "string" ? pkg.description : "",
      source: "",
    };
    try {
      const sourcePath = join(pkgDir, entry);
      if (!existsSync(sourcePath)) throw new Error(`缺少客户端入口 ${entry}`);
      const source = readFileSync(sourcePath, "utf8");
      if (Buffer.byteLength(source, "utf8") > MAX_CLIENT_SOURCE) throw new Error("客户端脚本超过 2MB");
      item.source = source;
    } catch (error) {
      item.error = error instanceof Error ? error.message : String(error);
    }
    out.push(item);
  }
  return out;
}

/** dev only：GET /api/dasep-plugin-clients 返回当前已安装启用插件的 web 客户端源码。 */
function pluginClientBundlesDev(): Plugin {
  return {
    name: "dasep:plugin-client-bundles-dev",
    configureServer(server) {
      server.middlewares.use("/api/dasep-plugin-clients", (_req, res) => {
        res.setHeader("content-type", "application/json; charset=utf-8");
        try {
          res.end(JSON.stringify(readPluginClientBundles()));
        } catch (error) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
    },
  };
}

/** 从带 token 的 URL 拆出 origin 与 token。 */
function parseDsh(url: string): { origin: string; token: string } | null {
  try {
    const u = new URL(url);
    const token = u.searchParams.get("token");
    if (!token) return null;
    u.search = "";
    u.hash = "";
    return { origin: u.origin, token };
  } catch {
    return null;
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * DSH API 代理（dev 调试模式）：
 * 页面仍由 Vite(1420) 提供（热更新、可调试源码），`/api/*` 请求由本中间件转发到 last-url.txt
 * 里的 DSH origin（dev-all 首选 18818，端口漂移自动跟随；19387 是上游官方 Desktop 默认端口，与我们无关）。
 * DSH 只接受 authority-bound cookie 鉴权且拒绝浏览器跨站/跨源请求（sec-fetch-site/origin 栅栏），
 * 因此代理在 **Node 侧** 用 last-url.txt 里的 token 完成 token→cookie 交换，再携带 cookie 转发，
 * 浏览器侧保持同源（1420），无 CORS、无 token 泄漏。
 *
 * ⚠️ 交换必须**单飞**（见 {@link ensureReady}）。首屏会并发打出多个 `/api`
 * （`session/modelCatalog`、`session/list`、`skills/list`…）。若把「已就绪」标记放在拿到
 * cookie **之前**，第二个请求就会判为「已就绪、cookie 尚为空」→ **不带 cookie 转发 → 一次性 401**，
 * 而 401 重试分支又因 `cookie === null` 不触发 —— 表现正是「刚打开桌面版，选择模型就 401，
 * 点重试 / 刷新一下才好」。
 */
function dshApiProxy(): Plugin {
  let dsh: { origin: string; token: string } | null = null;
  let cookie: string | null = null;
  /** 进行中的 token→cookie 交换（单飞：并发请求共享同一个 Promise）。 */
  let exchange: Promise<boolean> | null = null;

  /**
   * 真正做一次 token→cookie 交换。
   * **只有校验通过（拿到 set-cookie）才置 `dsh`**：提前置位会让后续请求误判「已就绪但没有
   * cookie」，从而永久 401（重试分支也被 `cookie === null` 挡住）。
   */
  async function exchangeCookie(): Promise<boolean> {
    const url = readDshUrl();
    const parsed = url ? parseDsh(url) : null;
    if (!parsed) {
      dsh = null;
      cookie = null;
      return false;
    }
    try {
      // ⚠️ **只能用 `/`，不要改成 `/connect?interactions=answer`**（2026-11-15 回归复盘）：
      //   `/connect` 下发 v2 operator cookie，对应 `publishPeer()` 建的一个独立 Peer；
      //   `rpc-host.ts#admitConnection` 对该 Peer 只允许**一条** mux socket
      //   （`record.ownsSocket` → 第二条升级直接 409）。dev 下所有 `localhost:1420`
      //   客户端（Tauri 壳 / 浏览器标签 / 刷新前后）都经本代理转发并**共用这一枚 cookie**，
      //   于是先连上的正常、后连的永远 409，且整页刷新也解不掉（占坑的是别的连接）。
      //   `/` 下发 v1 浏览器 cookie → `browserPeer`，它不在 `peers` map 里，
      //   `admitConnection` 直接放行、永不 409 —— 桌面版同源托管走的就是这条路径。
      //
      //   另外 `$events/result` 回执走 **HTTP RPC** 并校验 `client.peer !== peer`
      //   （`gateway/src/index.ts:509`）。若给 mux 单独换 cookie、HTTP 继续用共享 cookie，
      //   两者分属不同 Peer，waterfall 回执会被拒 → 审批条 / 问询弹层永远不出现。
      //   所以 **HTTP 与 mux 必须共用同一枚 cookie**。
      //
      //   `/connect` 的初衷是让 `$events` 能开（需要 interactions=answer），但当前 profile
      //   并未装配 `@deepseek-ai/dsh-api-remotes`，`$events` 本来就走 `onUnavailable` 降级。
      //   真要启用时需**按客户端隔离 cookie**（每个浏览器上下文一个独立 Peer，且该上下文的
      //   HTTP 与 mux 用同一枚），而不是在代理层全局共用一枚 v2 cookie。
      const res = await fetch(`${parsed.origin}/?token=${encodeURIComponent(parsed.token)}`, {
        redirect: "manual",
      });
      const setCookie = res.headers.get("set-cookie");
      if (!setCookie) {
        // token 过期 / dev-all 尚未捕获到新 token：本次失败，保持「未就绪」等待下次重试。
        cookie = null;
        return false;
      }
      dsh = parsed;
      cookie = setCookie.split(";")[0]; // 只需 name=value
      return true;
    } catch {
      cookie = null;
      return false;
    }
  }

  /**
   * 确保当前持有一枚可用 cookie（并发安全）。成功返回 DSH origin，失败返回 null。
   * @param force - 忽略已有 cookie 强制重换（用于 401 后重试）。
   */
  async function ensureReady(force = false): Promise<string | null> {
    if (exchange === null) {
      // 端口/实例漂移检测：last-url 指向的 origin 与缓存的 dsh.origin 不一致（dev-all 因端口被占用
      // 顺延换了端口、或 DSH 重启换了端口）→ 缓存的 origin+cookie 立即作废，强制重换。
      // 否则代理会拿旧 origin 去 fetch → 连不上 → 502，且**永远走不到**下面「401 → 强制重换」的自愈分支。
      const url = readDshUrl();
      const current = url === null ? null : parseDsh(url);
      const drifted = current !== null && dsh !== null && current.origin !== dsh.origin;
      if (!force && !drifted && cookie !== null && dsh !== null) return dsh.origin;
      exchange = exchangeCookie().finally(() => {
        exchange = null;
      });
    }
    const pending = exchange;
    if (!(await pending)) return null;
    return dsh === null ? null : dsh.origin;
  }

  /** 首屏等待 DSH 就绪：总时长上限与退避序列（挂住请求等后端，超时才放行 502）。 */
  const READY_WAIT_TOTAL_MS = 15_000;
  const READY_WAIT_BASE_MS = 500;
  const READY_WAIT_MAX_MS = 2_000;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * ensureReady + 有限退避重试。
   *
   * 「壳先开、DSH 后起」的窗口里（dev-all 的 `waitForDshReady` 有一条不阻塞的放行路径：
   * 端口已监听但 last-url 还是旧 token），首屏请求会拿不到 cookie → 若直接 502，页面就是
   * 一屏报错。这里改成带退避地继续交换（每次都会重读 last-url，能追上端口漂移和新 token），
   * 把请求挂住等后端起来；总时长超限才 502。所有并发请求共享同一次交换（单飞），不会重试风暴。
   */
  async function ensureReadyWaiting(): Promise<string | null> {
    const deadline = Date.now() + READY_WAIT_TOTAL_MS;
    let wait = READY_WAIT_BASE_MS;
    for (;;) {
      const origin = await ensureReady();
      if (origin !== null) return origin;
      if (Date.now() + wait > deadline) return null;
      await sleep(wait);
      wait = Math.min(wait * 2, READY_WAIT_MAX_MS);
    }
  }

  return {
    name: "dasep:dsh-api-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "";
        // 哪些请求该转给 DSH（2026-11-12 扩成通用规则）
        //
        // 背景：插件除了 `/api` 之外，还会在 DSH webserver 上挂**自己的路由**（
        // `/plugins/<pkg>/…` 是 DSH 给插件的约定前缀，各家还会按需自造路径，也可能
        // 提供一个供设置页 iframe 嵌入的 HTML 页面）。dev 页面在 Vite 1420、DSH 在
        // 18818，只代理 `/api` 时这些路径会被 Vite 的 SPA 兜底成 index.html —— 插件
        // 拿到一段 HTML、json 解析失败，于是设置页显示「请求失败」/「未绑定代理」。
        //
        // 通用判据（不针对某个插件，也不维护插件清单）：
        //  1) DSH 的固定命名空间一律转发：/api /plugins /qqbot /mcp（约定前缀，谁用都行）；
        //  2) 其余**非导航**请求（Accept 不含 text/html）、且不是 Vite 自己的资源
        //     （/@… /src/ /node_modules/ 或带文件扩展名）→ 转发：插件自造路由随便起名都能透；
        //  3) 请求 HTML 的**嵌入**子资源（iframe / frame / embed / object，即浏览器给出的
        //     `Sec-Fetch-Dest` 不是 `document`）→ 也转发：这是插件设置页内嵌 Web UI 的
        //     通用形态，页面自己顶栏导航（destination=document）仍然留给 Vite 的 SPA。
        if (url === "" || url === "/") return next();
        const dshNamespace = /^\/(?:api|plugins|qqbot|mcp)(?:\/|$)/.test(url);
        if (!dshNamespace) {
          if (req.method !== "GET" && req.method !== "POST") return next();
          const accept = String(req.headers.accept ?? "");
          const dest = String(req.headers["sec-fetch-dest"] ?? "");
          const embedded = dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
          if (accept.includes("text/html") && !embedded) return next();
          const pathOnly = url.split("?")[0] ?? "";
          if (embedded) {
            // 嵌入页是插件自己的 HTML，路径可能带扩展名（…/ui.html）；只挡 Vite 内部资源。
            if (/^\/[@]/.test(pathOnly) || /^\/(?:src|node_modules)(?:\/|$)/.test(pathOnly)) return next();
          } else {
            if (/^\/[@]/.test(pathOnly)) return next(); // /@vite/client、/@fs/、/@id/
            if (/^\/(?:src|node_modules|assets|public|design|data)\//.test(pathOnly)) return next();
            const lastSegment = pathOnly.slice(pathOnly.lastIndexOf("/") + 1);
            if (lastSegment.includes(".")) return next(); // 带扩展名 = 资源文件，交给 Vite
          }
        }
        // 等就绪（并发安全）：所有首屏并发请求都排在同一次交换之后，不会有人空手转发。
        // 失败不立刻 502：ensureReadyWaiting 会带退避继续等（见上），后端起来后这批请求自然成功。
        const origin = await ensureReadyWaiting();
        if (origin === null) {
          res.statusCode = 502;
          res.end("dasep: DSH 未就绪（等待 15s 仍不可用；先执行 pnpm dev:all 拉起 DSH）");
          return;
        }
        /**
         * 通用请求头透传（2026-11-12）：插件 host 端普遍用自己的自定义头做写入鉴权
         * （写保护标记、幂等键、自定义 token 等）。此前这里只手工放 content-type + cookie，
         * 其余请求头一律丢弃 —— 插件 POST 到 DSH 时头被剥掉，host 回 403「缺头」，
         * 界面表现就是「点保存 / 重新登录没反应」。规则不认插件名：默认全部透传，
         * 只排除三类不能透传的头：
         *   1) hop-by-hop / 传输层：body 由 fetch 重新编码，长度与压缩必须交给 undici；
         *   2) 本代理接管：host（upstream 端口不同）、cookie（用 token 换来的 DSH cookie
         *      覆盖浏览器 1420 的 cookie）、accept-encoding（undici 自行协商）；
         *   3) 浏览器跨源指纹：origin / referer / sec-fetch-* —— DSH 有跨站栅栏，
         *      这些指纹应在代理边界终止，透到 18818 反而会被拒。
         */
        const SKIP_REQUEST_HEADERS = new Set([
          "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
          "te", "trailer", "transfer-encoding", "upgrade",
          "host", "content-length", "cookie", "accept-encoding",
          "origin", "referer",
          "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
        ]);
        const headers: Record<string, string> = {};
        for (const [name, raw] of Object.entries(req.headers)) {
          const lower = name.toLowerCase();
          if (SKIP_REQUEST_HEADERS.has(lower) || lower.startsWith("sec-ch-ua")) continue;
          if (typeof raw === "string") headers[lower] = raw;
          else if (Array.isArray(raw)) headers[lower] = raw.join(", ");
        }
        if (cookie !== null) headers["cookie"] = cookie;
        // Buffer 运行时可直接作 fetch body（undici 接受 Uint8Array）；这里断言绕过
        // DOM lib 的 BodyInit 窄化（本文件不进 tsc 构建，但别给手工检查添新错）。
        const body =
          req.method === "GET" || req.method === "HEAD"
            ? undefined
            : ((await readBody(req)) as unknown as BodyInit);

        let upstream: Response | null = null;
        let firstError: unknown = null;
        try {
          upstream = await fetch(`${origin}${req.url}`, { method: req.method, headers, body, redirect: "manual" });
        } catch (error) {
          firstError = error;
        }
        if (upstream === null) {
          // 连不上缓存的 origin（DSH 换实例/端口 / 刚崩）：强制重换一次 cookie 再试一发。
          // 重试用的 origin 由 ensureReady(true) 重新解析 last-url 得到。
          const retryOrigin = await ensureReady(true);
          if (retryOrigin !== null) {
            if (cookie !== null) headers["cookie"] = cookie;
            try {
              upstream = await fetch(`${retryOrigin}${req.url}`, {
                method: req.method,
                headers,
                body,
                redirect: "manual",
              });
            } catch {
              /* 落到下面统一 502 */
            }
          }
        }
        if (upstream === null) {
          res.statusCode = 502;
          res.end(
            `dasep: DSH 转发失败：${
              firstError === null ? "重换 cookie 后仍连不上 upstream" : String(firstError)
            }`,
          );
          return;
        }
        if (upstream.status === 401) {
          // DSH 重启 / token 轮换导致 cookie 失效 → 强制重换一次再试。
          const retryOrigin = await ensureReady(true);
          if (retryOrigin !== null) {
            if (cookie !== null) headers["cookie"] = cookie;
            try {
              upstream = await fetch(`${retryOrigin}${req.url}`, {
                method: req.method,
                headers,
                body,
                redirect: "manual",
              });
            } catch {
              /* 下面统一按当前 upstream 状态回写 */
            }
          }
        }
        const ct = upstream.headers.get("content-type") ?? "";
        // SSE（插件推送端点，如 /api/our-free-model/events）是长连流：
        // 下面 arrayBuffer() 会一直等到流关闭才回写，浏览器 EventSource 永远收不到首帧。
        // 这里改成边读边转发；客户端断开时主动 cancel 上游，避免占住连接池。
        if (ct.includes("text/event-stream") && upstream.body !== null) {
          res.statusCode = upstream.status;
          res.setHeader("content-type", ct);
          res.setHeader("cache-control", "no-cache");
          const reader = upstream.body.getReader();
          const pump = async (): Promise<void> => {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
            res.end();
          };
          void pump().catch(() => res.end());
          res.on("close", () => {
            void reader.cancel().catch(() => {});
          });
          return;
        }
        /**
         * 装配滞后自愈（通用，不认插件名）：壳的插件 tab 直接读 profile manifest 生成，
         * 新装插件的页面立刻出现；但 host 半身要等 DSH 重载装配树，这段窗口里 DSH 对
         * /plugins/<pkg>/… 等命名空间一律 404 —— 插件据此判定「宿主不可写」，按钮全灰、
         * 读到一屏 HTTP 404。等 DSH 热重载完成后重试同一只读请求即可自动恢复，
         * 不必要求用户手动刷新页面或重启 DSH。只重试无 body 的 GET/HEAD，写操作不重试
         * （避免重复提交）；仍 404 就留一条能自证的诊断。
         */
        let pluginHostMissing = false;
        if (
          upstream.status === 404 &&
          (req.method === "GET" || req.method === "HEAD") &&
          /^\/(?:plugins|qqbot|__bili|mcp)(?:\/|$)/.test(url)
        ) {
          for (const delay of [700, 1500]) {
            await sleep(delay);
            try {
              const retry = await fetch(`${origin}${req.url}`, {
                method: req.method,
                headers,
                redirect: "manual",
              });
              void upstream.body?.cancel().catch(() => {});
              upstream = retry;
              if (retry.status !== 404) break;
            } catch {
              /* 保留原 404，交给下面的诊断 */
            }
          }
          pluginHostMissing = upstream.status === 404;
        }
        if (pluginHostMissing) {
          console.warn(
            `[dasep:dsh-api-proxy] ${req.method ?? "GET"} ${url} -> 404：插件 host 端可能尚未装配（新装插件需等待 DSH 热重载或重启）`,
          );
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.statusCode = upstream.status;
        if (ct) res.setHeader("content-type", ct);
        res.end(buf);
      });

      // follow/control 等实时流端点（/api/remote.mux）走 WebSocket upgrade：
      // dshApiProxy 的 middleware 只覆盖 HTTP /api/*，不处理 upgrade；这里补一个 WS 隧道，
      // 复用同一 token→cookie 交换，把 /api/remote.mux 的升级转发到 DSH。
      // 没有它，前端 follow（stream.ts 连 ws://同源/api/remote.mux）在 dev 下连不通 DSH，
      // 收不到任何增量帧 → 聊天 30s 超时（生产同源托管 dist 时天然可用）。
      server.httpServer?.on("upgrade", (req, socket, head) => {
        if (!req.url || !req.url.startsWith("/api/remote.mux")) return;
        void (async () => {
          // 复用 `ensureReady` 的同一枚 v1 浏览器 cookie：不能给 mux 单独换 v2 operator
          // cookie（会让所有 1420 客户端抢同一个 Peer 的 mux 席位 → 409），也不能让它与
          // HTTP 的 `$events/result` 回执分属不同 Peer（见 exchangeCookie 里的复盘注释）。
          const origin = await ensureReady();
          if (origin === null || cookie === null) {
            socket.destroy();
            return;
          }
          const u = new URL(origin);
          const up = net.createConnection(Number(u.port), u.hostname, () => {
            const key = typeof req.headers["sec-websocket-key"] === "string" ? req.headers["sec-websocket-key"] : "";
            const ver = typeof req.headers["sec-websocket-version"] === "string" ? req.headers["sec-websocket-version"] : "13";
            up.write(
              [
                `GET /api/remote.mux HTTP/1.1`,
                `Host: ${u.hostname}:${u.port}`,
                `Connection: Upgrade`,
                `Upgrade: websocket`,
                `Cookie: ${cookie}`,
                `Sec-WebSocket-Key: ${key}`,
                `Sec-WebSocket-Version: ${ver}`,
                ``,
                ``,
              ].join("\r\n"),
            );
            if (head && head.length) up.write(head);
            up.on("data", (d: Buffer) => {
              if (!socket.destroyed) socket.write(d);
            });
            socket.on("data", (d: Buffer) => {
              if (!up.destroyed) up.write(d);
            });
            up.on("close", () => socket.destroy());
            socket.on("close", () => up.destroy());
            up.on("error", () => socket.destroy());
            socket.on("error", () => up.destroy());
          });
          up.on("error", () => socket.destroy());
        })();
      });
    },
  };
}

/**
 * 前端功能模块清单（配置驱动，运行时动态加载，全部放在前端侧）。
 *
 * 两层配置：
 *   - `dasep.modules.yml`（启用清单）：只声明要装配哪些模块（`- id:`，支持分组缩进）。
 *   - 每个模块的 `plugin.manifest.yml`：声明自身前端产物的 `dist` / `entry` / `css` /
 *     `framework`（技术栈）。壳**只读取、不写死** —— 不同模块可用不同技术栈
 *     （react / vue / 其他语言），改产物名只需动自己的 manifest。
 * 本插件读取两者，推导每个模块的独立打包产物 URL（未构建则跳过），伺服为前端可 fetch 的
 * `/frontend-modules.json`：
 *   - dev：Vite middleware 实时伺服（改 yml / manifest / 重建产物后即时生效）；
 *   - build：随壳产物 emit 进 dist（递归拷模块 dist，含 code-split chunk / assets）。
 * 前端 loader 只 fetch 该 JSON 再动态加载产物，不依赖 Tauri invoke、不写死任何模块路径。
 */
// ── 模块装配约定：产物名 / 目录 / 技术栈由每个模块自己的 plugin.manifest.yml 声明 ──
// 壳只读取，不写死（见顶部 readPluginManifest / MODULES_YML / MODULES_DIR / MODULES_OUTPUT_DIR）。
// 这样不同模块可用不同技术栈（react / vue / 其他语言），改产物名只需动自己的 manifest。

/**
 * 递归把模块 dist 目录的全部文件作为 asset emit 进壳 dist 的 outBase 子目录，
 * 保证动态 import 的子 chunk / assets 在生产静态伺服下不 404。
 */
function copyModuleDistToBundle(
  ctx: { emitFile: (file: { type: "asset"; fileName: string; source: Buffer | string }) => void },
  srcDir: string,
  outBase: string,
): void {
  for (const name of readdirSync(srcDir)) {
    const abs = join(srcDir, name);
    if (statSync(abs).isDirectory()) {
      copyModuleDistToBundle(ctx, abs, `${outBase}/${name}`);
    } else {
      ctx.emitFile({ type: "asset", fileName: `${outBase}/${name}`, source: readFileSync(abs) });
    }
  }
}

function frontendModulesManifest(): Plugin {
  const desktopDir = fileURLToPath(new URL(".", import.meta.url)); // dasep-desktop/
  const root = join(desktopDir, ".."); // 仓库根（由本配置文件位置反推，不写死绝对路径）

  /**
   * 读启用清单（dasep.modules.yml）+ 各模块 plugin.manifest.yml，推导每个已构建模块的产物。
   * 产物名 / 目录 / 技术栈全部来自模块 manifest，壳不写死。
   */
  function resolveModules(): {
    id: string;
    dist: string;
    entryFile: string;
    cssFile: string | null;
    framework: string | null;
  }[] {
    const ymlPath = join(root, MODULES_YML);
    if (!existsSync(ymlPath)) return [];
    // 支持分组格式（如 `- insert:` 下的缩进 `- id:`），不要求扁平。
    const ids = readFileSync(ymlPath, "utf8")
      .split("\n")
      .map((l) => /^\s*-\s*id:\s*([\w.-]+)/.exec(l)?.[1])
      .filter((x): x is string => Boolean(x));
    const out: {
      id: string;
      dist: string;
      entryFile: string;
      cssFile: string | null;
      framework: string | null;
    }[] = [];
    for (const id of ids) {
      const slug = id.replace(".", "-");
      const fe = readPluginManifest(join(root, MODULES_DIR, slug, "plugin.manifest.yml"));
      if (!fe) continue;
      const dist = join(root, MODULES_DIR, slug, fe.dist);
      const entry = join(dist, fe.entry);
      if (!existsSync(entry)) continue; // 未构建（dist 缺失）的模块跳过
      const css = fe.css ? join(dist, fe.css) : null;
      out.push({
        id,
        dist,
        entryFile: fe.entry,
        cssFile: css && existsSync(css) ? fe.css! : null,
        framework: fe.framework,
      });
    }
    return out;
  }

  /** 读取 dasep.modules.yml 的 builtin.<key>（内置 UI 要排除的项 id，如 settingsDisabled/menuDisabled/topbarDisabled）。
   *  逐行解析：`- 项` 收集；注释 / 空行跳过不中断；遇到其他内容段结束。 */
  function resolveBuiltinList(ymlPath: string, key: string): string[] {
    if (!existsSync(ymlPath)) return [];
    const raw = readFileSync(ymlPath, "utf8");
    const blk = raw.match(/^builtin\s*:\s*\n((?:[ \t].*\n?)*)/m);
    if (!blk) return [];
    const out: string[] = [];
    let inSec = false;
    for (const line of blk[1].split(/\r?\n/)) {
      if (new RegExp(`^\\s*${key}\\s*:\\s*$`).test(line)) {
        inSec = true;
        continue;
      }
      if (!inSec) continue;
      const m = /^\s*-\s*([\w.-]+)\s*$/.exec(line);
      if (m) {
        out.push(m[1]);
        continue;
      }
      if (/^\s*(#|$)/.test(line)) continue; // 注释 / 空行：跳过不中断
      inSec = false; // 其他内容（下一 key / 缩进结束）→ 段结束
    }
    return out;
  }

  /** 读取 dasep.modules.yml 的 builtin.<key> 标量值（如 startPage: hub.materials）。 */
  function resolveBuiltinScalar(ymlPath: string, key: string): string | null {
    if (!existsSync(ymlPath)) return null;
    const raw = readFileSync(ymlPath, "utf8");
    const m = raw.match(new RegExp(`^\\s*${key}\\s*:\\s*([\\w.-]+)\\s*$`, "m"));
    return m ? m[1] : null;
  }

  /** 读取 dasep.command.yml 顶层的 excludes（斜杠命令/技能排除，用原始名）。
   *  逐行解析：`- 项` 收集；注释 / 空行跳过不中断（旧实现被 excludes 后的注释行打断、返回空）。 */
  function resolveCommandExcludes(): string[] {
    const commandYml = join(root, COMMAND_YML);
    if (!existsSync(commandYml)) return [];
    const raw = readFileSync(commandYml, "utf8");
    const out: string[] = [];
    let inSec = false;
    for (const line of raw.split(/\r?\n/)) {
      if (/^\s*excludes\s*:\s*$/.test(line)) {
        inSec = true;
        continue;
      }
      if (!inSec) continue;
      const m = /^\s*-\s*([\w.-]+)\s*$/.exec(line);
      if (m) {
        out.push(m[1]);
        continue;
      }
      if (/^\s*(#|$)/.test(line)) continue; // 注释 / 空行：跳过不中断
      inSec = false; // 其他内容 → 段结束
    }
    return out;
  }

  /** 内置 UI 配置（统一排除列表 + 命令排除 + 启动默认页），统一伺服给前端（dev middleware / build emit 同源）。 */
  function resolveBuiltinConfig(ymlPath: string) {
    return {
      excludes: resolveBuiltinList(ymlPath, "excludes"),
      commandsExcludes: resolveCommandExcludes(),
      startPage: resolveBuiltinScalar(ymlPath, "startPage"),
    };
  }

  /** 绝对路径 → 前端可访问的 URL（dev 下用 Vite 的 /@fs 前缀伺服）。 */
  function toUrl(abs: string): string {
    return "/@fs/" + abs.replace(/\\/g, "/");
  }

  /** 模块清单 → 前端 fetch 的 JSON（id + 产物 URL）。 */
  function toManifest(modules: ReturnType<typeof resolveModules>) {
    return modules.map((m) => ({
      id: m.id,
      entry: toUrl(join(m.dist, m.entryFile)),
      css: m.cssFile ? toUrl(join(m.dist, m.cssFile)) : null,
    }));
  }

  return {
    name: "dasep:frontend-modules",
    configureServer(server) {
      server.middlewares.use("/frontend-modules.json", (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(toManifest(resolveModules())));
      });
      server.middlewares.use("/frontend-config.json", (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(resolveBuiltinConfig(join(root, MODULES_YML))));
      });
    },
    generateBundle() {
      // 生产：把每个已构建模块的 dist 目录（含 code-split chunk、assets）递归拷进
      // 壳 dist/modules/<slug>/，并落下指向 /modules/<slug>/... 的清单 URL。
      // 产物名 / 目录来自模块 manifest（不写死），且不再写死 dev 专用的 /@fs/ 前缀。
      const modules = resolveModules();
      const manifest: { id: string; entry: string; css: string | null }[] = [];
      for (const m of modules) {
        const slug = m.id.replace(".", "-");
        const outBase = `${MODULES_OUTPUT_DIR}/${slug}`;
        copyModuleDistToBundle(this, m.dist, outBase);
        manifest.push({
          id: m.id,
          entry: `/${outBase}/${m.entryFile}`,
          css: m.cssFile ? `/${outBase}/${m.cssFile}` : null,
        });
      }
      this.emitFile({
        type: "asset",
        fileName: "frontend-modules.json",
        source: JSON.stringify(manifest),
      });
      this.emitFile({
        type: "asset",
        fileName: "frontend-config.json",
        source: JSON.stringify(resolveBuiltinConfig(join(root, MODULES_YML))),
      });
    },
  };
}

/**
 * 注入 import map：把动态加载的模块 external 的裸依赖（react / react-dom /
 * react-dom/client / react/jsx-runtime / dasep-common）映射到壳单独打包的
 * vendor-shim chunk。生产（静态伺服、无 Vite transform）下浏览器原生 ESM 才能解析
 * 这些裸说明符，且共享壳的同一份 React / 装配核心单例。dev 不跑 generateBundle，
 * 由 Vite transform 重写裸说明符，无需本插件。
 */
function importMapInjector(): Plugin {
  return {
    name: "dasep:import-map",
    // 必须在 Vite 内置 html 插件之前注入，确保 import map 落在 <head> 最前、
    // 早于任何 <script type="module">（否则浏览器忽略 import map）。
    enforce: "pre",
    transformIndexHtml(html) {
      // 仅生产构建注入：dev 由 Vite transform 重写裸说明符，且不存在 vendor-shim.js。
      if (process.env.NODE_ENV !== "production") return html;
      // 仅当启用清单里存在 react 技术栈模块时才注入 react 系列映射：
      // 共享壳的同一份 React / 装配核心单例（避免 hook 跨边界失效、契约多实例）。
      // 非 react 模块（framework: vue / none …）不会触发 —— 真正支持多技术栈。
      const needsReact = readEnabledFrameworks().some((f) => f === "react" || f === null);
      if (!needsReact) return html;
      const imports: Record<string, string> = {
        react: "/vendor-shim.js",
        "react-dom": "/vendor-shim.js",
        "react-dom/client": "/vendor-shim.js",
        "react/jsx-runtime": "/vendor-shim.js",
        "@dasep-ai/common": "/vendor-shim.js",
        "@dasep-ai/component": "/vendor-shim.js",
      };
      const mapScript = `<script type="importmap">${JSON.stringify({ imports })}</script>`;
      // 注入到 <head> 之后（最前），保证早于 Vite 后注入的入口 module script。
      return html.replace("<head>", `<head>\n${mapScript}`);
    },
  };
}

/**
 * 剥离 ANSI 颜色转义（SGR，`\x1b[<n>m`），避免带色日志在落盘 / 非 TTY 查看器里显示为乱码。
 */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * 安静 logger：抑制 Vite 默认的 dev server 启动横幅（「VITE vX ready in …」「Local: http://…」行）
 * 与 ANSI 颜色码。这些横幅经 dev-all 的 ProcessGuard 捕获后会**双写**进日志（见 ProcessGuard 默认
 * onLine：fallbackLine 与 this.logger 各写一次）且不被解析 → 表现为「重复 + 乱码」，对开发无实用价值。
 * 其余信息（报错、warn、HMR 更新等）原样透传（仅去色），不影响排障。
 */
function quietLogger(): Logger {
  const base = createLogger();
  const isBanner = (msg: string): boolean =>
    /VITE v\d[\s\S]*?ready in/i.test(msg) || /Local:\s+https?:\/\//i.test(msg);
  return {
    ...base,
    clearScreen: () => {}, // 等同顶层 clearScreen:false —— 保留 Tauri / Rust 编译日志
    info(msg, opts) {
      if (isBanner(msg)) return;
      base.info(stripAnsi(msg), opts);
    },
    warn(msg, opts) {
      if (isBanner(msg)) return;
      base.warn(stripAnsi(msg), opts);
    },
    error(msg, opts) {
      base.error(stripAnsi(msg), opts);
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  // 安静 logger：抑制 Vite 启动横幅 + 去色，避免被 dev-all 的 ProcessGuard 双写成「乱码 + 重复」。
  customLogger: quietLogger(),
  // UI 源码目录（index.html 位于 src/ 下）
  root: "src",
  // pluginClientBundlesDev 必须排在 dshApiProxy 之前：后者拦截所有 /api/*，
  // 专用端点要先命中，否则会被当成 DSH RPC 转发过去（404）。
  plugins: [react(), pluginClientBundlesDev(), dshApiProxy(), frontendModulesManifest(), importMapInjector()],

  // 插件页面（dasep-modules/*/frontend）随壳构建时复用壳的 React 运行时：
  // 模块文件位于 dasep-modules（包外），import react 无法从自身目录向上解析到
  // pnpm 未提升到根的依赖，故经 alias 指回 dasep-desktop/node_modules。
  // dasep-common 是全集库（含 node 端 paths/http/crypto 等）；壳与模块前端只在
  // 浏览器里消费它的浏览器安全子集（chat/rpc/schema/permission-approval/dsh-tools/
  // dsh-rpc/ui/log），故把裸名 alias 到纯浏览器的 dist/ui 入口（该入口再导出上述子域），
  // 避免把 node 内置模块拉进浏览器 bundle（否则 vite 会 node 外部化报错）。
  resolve: {
    // 数组形式 + 精确正则，避免前缀误伤；子路径 import 已全部收敛为根包名，alias 只命中裸名即可。
    alias: [
      // 插件页面 / 模块产物在 dasep-modules（包外），import react 无法从自身目录向上
      // 解析到 pnpm 未提升到根的依赖，故经 alias 指回 dasep-desktop/node_modules。
      { find: /^react$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/react") },
      {
        find: /^react\/jsx-runtime$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/react/jsx-runtime.js"),
      },
      {
        find: /^react-dom$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/react-dom"),
      },
      // dasep-common 是全集库（含 node 端 paths/http/crypto 等）；壳与模块前端只在
      // 浏览器里消费它的浏览器安全子集（chat/rpc/schema/permission-approval/dsh-tools/
      // dsh-rpc/ui/log），故把裸名 alias 到纯浏览器的 dist/ui 入口（该入口再导出上述子域），
      // 避免把 node 内置模块拉进浏览器 bundle（否则 vite 会 node 外部化报错）。
      {
        find: /^@dasep-ai\/common$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "../dasep-common/dist/ui/index.js"),
      },
      // dasep-component 是纯浏览器 UI 源码包（tsx + scss，无 node 依赖），直接指到源码入口，
      // 壳与模块共享同一份实现；scss 子路径（dasep-component/src/styles/*.module.scss）不走本
      // alias（精确正则不误伤），经 node_modules 的 exports 通配解析后由各消费方 vite 编译。
      {
        find: /^@dasep-ai\/component$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "../dasep-component/src/index.ts"),
      },
      // chat-view（@dasep-ai/component 深路径，位于 dasep-component 包内）依赖的浏览器包：
      // pnpm 未提升到 dasep-component，壳构建从该处解析不到 node_modules，故指回壳自己的
      // node_modules（与模块前端 vite alias 同语义）。
      { find: /^katex$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/katex") },
      {
        find: /^katex\/dist\/katex\.min\.css$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/katex/dist/katex.min.css"),
      },
      {
        find: /^@tanstack\/react-virtual$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@tanstack/react-virtual"),
      },
      { find: /^@mcp-ui\/client$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@mcp-ui/client") },
      { find: /^@tauri-apps\/api\/core$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@tauri-apps/api/core.js") },
      // shiki（markdown 高亮 worker）：chat-view 位于 dasep-component（pnpm 未提升），
      // 指回壳 node_modules 的 core / engine-javascript 入口。
      { find: /^shiki\/core$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/shiki/dist/core.mjs") },
      {
        find: /^shiki\/engine\/javascript$/,
        replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/shiki/dist/engine-javascript.mjs"),
      },
      // @shikijs/langs/<lang>（highlight.ts 语言包，dist 单文件入口）──逐个指回壳 node_modules：
      { find: /^@shikijs\/langs\/typescript$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/typescript.mjs") },
      { find: /^@shikijs\/langs\/shellscript$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/shellscript.mjs") },
      { find: /^@shikijs\/langs\/json$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/json.mjs") },
      { find: /^@shikijs\/langs\/python$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/python.mjs") },
      { find: /^@shikijs\/langs\/go$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/go.mjs") },
      { find: /^@shikijs\/langs\/rust$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/rust.mjs") },
      { find: /^@shikijs\/langs\/yaml$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/yaml.mjs") },
      { find: /^@shikijs\/langs\/html$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/html.mjs") },
      { find: /^@shikijs\/langs\/css$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/css.mjs") },
      { find: /^@shikijs\/langs\/sql$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/sql.mjs") },
      { find: /^@shikijs\/langs\/markdown$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/markdown.mjs") },
      { find: /^@shikijs\/langs\/diff$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/diff.mjs") },
      { find: /^@shikijs\/langs\/java$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/java.mjs") },
      { find: /^@shikijs\/langs\/cpp$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/cpp.mjs") },
      { find: /^@shikijs\/langs\/c$/, replacement: join(fileURLToPath(new URL(".", import.meta.url)), "node_modules/@shikijs/langs/dist/c.mjs") },
    ],
  },

  // CSS Modules：只导出 camelCase 键（.tb-brand → style.tbBrand）
  css: {
    modules: {
      localsConvention: "camelCaseOnly",
    },
  },

  // 防止 Vite 清屏，保留 Tauri 编译日志
  clearScreen: false,
  server: {
    // 放行 dev server 伺服包外文件：模块产物/源码位于 dasep-modules（仓库根下），
    // Vite 默认只允许 root(src) 内，否则 dev 下懒加载模块 chunk 会 404、页面卡「加载中」。
    fs: {
      allow: [join(fileURLToPath(new URL(".", import.meta.url)), "..")],
    },
    // 与 tauri.conf.json 中 devUrl 保持一致
    port: 1420,
    strictPort: true,
    host: host || false,
    // 关掉 Vite 默认打印的「Local: http://…」行（已由上述 quietLogger 兜底过滤，双保险）
    printUrls: false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 避免监听 Rust 目录触发无谓重载
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // 输出到项目根 dist/（tauri.conf.json 的 frontendDist 指向 ../dist）
    outDir: "../dist",
    emptyOutDir: true,
    rollupOptions: {
      /**
       * **为什么不能把 vendor-shim 提为 `input entry`**：试过 —— 但它的消费者是
       * **运行时 import map**（构建期不可见），且 manualChunks 里 `id.includes("vendor-shim")`
       * 会把它的 entry 身份抢回普通 chunk ⇒ 加 `preserveEntrySignatures:'strict'` 也没用，导出依旧被摇。
       *
       * **采用的办法**：给它制造一个**跨 chunk 的真实具名 import 消费者** —— 见 `src/keepExportsAtRuntime.ts`。
       * Rollup 只在「没人按名字 import 某个导出」时才摇掉它；有个落在**别的 chunk**的模块具名 import
       * 全部符号，vendor-shim chunk 就**必须**把它们列进 `export{...}`。
       * ⚠️ 关键：**不能**让 retention 模块落进 vendor-shim 自身所在 chunk（否则 Rollup 判为 chunk 内
       * 部调用，照样不导出）—— 所以它文件名刻意不含 `vendor-shim`，绕开 manualChunks 的归拢规则。
       * 另配 `minifyInternalExports:false` 保住导出**名字**不被压缩。二者缺一不可。
       */
      output: {
        /**
         * 必须关。默认值 true 会把「没有其它 chunk 引用」的导出名压成短名 —— 包括本 shim 这类
         * **只被运行时（import map）消费**的入口导出（rollup 眼里它没有消费者）。
         * 关掉后导出名保留原样，浏览器原生 ESM 才能按字面名取到 react / common / component 的符号。
         * 代价：壳内部 chunk 间的导出名也不再压缩，实测体积增量可忽略（<1%）。
         * ⚠️ 只关它还不够 —— 没有构建期消费者的符号仍会被 tree-shake 掉，见 main.tsx 的命名空间持有。
         */
        minifyInternalExports: false,
        // P1/P2 性能优化：把体积大头依赖拆成独立 chunk，浏览器并行加载。
        //  - react-vendor / tauri：首屏常驻，单独拆以便缓存复用；
        //  - katex：MathBlock 已改为动态 import，仅含数学块的消息才按需加载此 chunk；
        //  - shiki：**不再**在此静态列出 —— 它已整体搬进 highlightWorker（Web Worker），
        //    由 Vite 自动归入 Worker 独立 chunk，主线程首屏包完全不含 shiki。
        // dasep-common 为本地 workspace 源码，跟随调用方 chunk，不单独拆。
        // 共享运行时依赖（react 全家桶 + dasep-common）统一收进 vendor-shim chunk：
        // 动态加载的模块 external 了这些裸依赖，生产下靠 import map 映射到 vendor-shim
        // 共享单例（React 多实例会让 hook 跨边界失效，dasep-common 多实例会破坏装配契约）。
        manualChunks(id) {
          if (id.includes("vendor-shim")) return "vendor-shim";
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/")
          )
            return "vendor-shim";
          if (id.includes("dasep-common")) return "vendor-shim";
          // dasep-component 同样进 shim：模块 bundle 把它 external 了，生产只能从 /vendor-shim.js
          // 取 —— 必须与壳共用同一份 UI / store 单例（多实例会让 hook 跨边界失效、store 状态分裂）。
          // 两条命中覆盖「workspace 源码路径」与「经 node_modules/@dasep-ai/component 软链解析」两种写法。
          if (id.includes("dasep-component") || id.includes("@dasep-ai/component")) return "vendor-shim";
          if (id.includes("node_modules/katex/")) return "katex";
          if (id.includes("@tauri-apps/api")) return "tauri";
        },
        // vendor-shim 固定文件名（不随 hash 漂移），供 import map 在 transformIndexHtml 里静态引用。
        chunkFileNames: (chunkInfo) =>
          chunkInfo.name === "vendor-shim" ? "vendor-shim.js" : "assets/[name]-[hash].js",
      },
    },
  },
});

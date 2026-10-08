import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import os from "node:os";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";

// Tauri 开发环境下由宿主提供的 host（如局域网真机调试）
const host = process.env.TAURI_DEV_HOST;

// dev-all 捕获 DSH 访问地址（http://127.0.0.1:19387/?token=...）的落盘位置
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
 * 页面仍由 Vite(1420) 提供（热更新、可调试源码），`/api/*` 请求由本中间件转发到 DSH(19387)。
 * DSH 只接受 authority-bound cookie 鉴权且拒绝浏览器跨站/跨源请求（sec-fetch-site/origin 栅栏），
 * 因此代理在 **Node 侧** 用 last-url.txt 里的 token 完成 token→cookie 交换，再携带 cookie 转发，
 * 浏览器侧保持同源（1420），无 CORS、无 token 泄漏。
 */
function dshApiProxy(): Plugin {
  let dsh: { origin: string; token: string } | null = null;
  let cookie: string | null = null;

  async function refreshCookie(): Promise<boolean> {
    const url = readDshUrl();
    const parsed = url ? parseDsh(url) : null;
    if (!parsed) {
      dsh = null;
      cookie = null;
      return false;
    }
    dsh = parsed;
    try {
      const res = await fetch(`${parsed.origin}/?token=${encodeURIComponent(parsed.token)}`, {
        redirect: "manual",
      });
      const setCookie = res.headers.get("set-cookie");
      if (!setCookie) return false;
      cookie = setCookie.split(";")[0]; // 只需 name=value
      return true;
    } catch {
      cookie = null;
      return false;
    }
  }

  return {
    name: "dasep:dsh-api-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith("/api/")) return next();
        if (!dsh) await refreshCookie();
        if (!dsh) {
          res.statusCode = 502;
          res.end("dasep: DSH 未就绪（先执行 pnpm dev:all 拉起 DSH）");
          return;
        }
        const target = `${dsh.origin}${req.url}`;
        const headers: Record<string, string> = {};
        const contentType = req.headers["content-type"];
        if (typeof contentType === "string") headers["content-type"] = contentType;
        if (cookie) headers["cookie"] = cookie;
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);

        let upstream: Response;
        try {
          upstream = await fetch(target, { method: req.method, headers, body, redirect: "manual" });
        } catch (error) {
          res.statusCode = 502;
          res.end(`dasep: DSH 转发失败：${String(error)}`);
          return;
        }
        if (upstream.status === 401 && cookie) {
          // DSH 重启/token 失效 → 重换 cookie 再试一次
          cookie = null;
          await refreshCookie();
          if (cookie) {
            headers["cookie"] = cookie;
            try {
              upstream = await fetch(target, { method: req.method, headers, body, redirect: "manual" });
            } catch {
              /* 下面统一按当前 upstream 状态回写 */
            }
          }
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.statusCode = upstream.status;
        const ct = upstream.headers.get("content-type");
        if (ct) res.setHeader("content-type", ct);
        res.end(buf);
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  // UI 源码目录（index.html 位于 src/ 下）
  root: "src",
  plugins: [react(), dshApiProxy()],

  // CSS Modules：只导出 camelCase 键（.tb-brand → style.tbBrand）
  css: {
    modules: {
      localsConvention: "camelCaseOnly",
    },
  },

  // 防止 Vite 清屏，保留 Tauri 编译日志
  clearScreen: false,
  server: {
    // 与 tauri.conf.json 中 devUrl 保持一致
    port: 1420,
    strictPort: true,
    host: host || false,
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
  },
});

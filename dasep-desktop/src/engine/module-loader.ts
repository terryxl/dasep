/**
 * 功能模块前端加载器（正式生产方式，运行时动态加载，全部放在前端侧）。
 *
 * 壳不直接 import 模块源码，也不在源码写死模块清单：启动时 `fetch("/frontend-modules.json")`
 * 获取装配清单 + 产物 URL。该 JSON 由 Vite 插件（见 vite.config.ts `frontendModulesManifest`）
 * 在构建工具侧读取仓库根 `dasep.modules.yml`（只声明 `- id:`）推导生成——不依赖
 * Tauri invoke、不写死任何模块路径，浏览器标签页 / 桌面 app 都能用。
 *
 * - 装配哪些模块、产物在哪，全部由配置文件 + 约定推导决定——增删模块只改 yml。
 * - 产物加载走 `import(/* @vite-ignore *\/ url)`（原生动态加载，url 为 Vite /@fs 伺服路径）。
 * - CSS 由本加载器注入：dev 下 fetch 内容内联 `<style>`（最可靠），非 dev 回落 `<link>`。
 * - 单个模块失败不阻断其余（隔离失败，记日志）。
 *
 * ⚠️ 幂等纪律（曾经踩过：head 里出现两份同一模块的 index.css）：
 *   - **入口单飞**：`loadModuleBundles()` 全局只跑一轮（App effect 在 StrictMode 下会
 *     双调用、多处并发调用也常见），结果用同一 promise 复用，避免重复 import 同一产物；
 *   - **样式去重**：同一 CSS URL 只注入一次 —— 先看是否已落 DOM（`style[data-module-css]`
 *     / `link[data-module-css]` / `link[href]`），再用 in-flight promise 合并并发调用。
 *     HMR 整页刷新会重建模块状态，DOM 里残留的旧节点由 fallback 的 DOM 查询兜住。
 */
import { type Bundle, getDefaultLogger } from '@dasep-ai/common';

const log = getDefaultLogger("dasep-ui.module-loader");

/** 装配清单里的一条模块（entry/css 已是前端可访问的 URL）。 */
interface FrontendModuleInfo {
  id: string;
  entry: string;
  css?: string | null;
}

/** 整轮装配的单飞 promise：多处/多次调用共用同一次加载结果。 */
let assemblyTask: Promise<Bundle[]> | null = null;
/** 已注入完成的样式 URL（同一次页面生命周期内不再重复注入）。 */
const injectedCss = new Set<string>();
/** 正在注入的样式 URL → in-flight promise（并发调用同一 URL 时合并）。 */
const injectingCss = new Map<string, Promise<void>>();

/**
 * 异步加载全部已装配模块的前端产物（先注入样式，再加载 bundle），返回 Bundle 列表。
 * 清单获取失败（dev server 未起 / 无配置）时返回空数组，壳照常启动、只是无模块装配。
 * 幂等：重复调用返回同一结果（不再二次注入 CSS / 二次注册 bundle）。
 */
export function loadModuleBundles(): Promise<Bundle[]> {
  if (!assemblyTask) assemblyTask = loadModuleBundlesOnce();
  return assemblyTask;
}

/** 真正执行一轮装配（仅由 loadModuleBundles 调用一次）。 */
async function loadModuleBundlesOnce(): Promise<Bundle[]> {
  let list: FrontendModuleInfo[] = [];
  try {
    const res = await fetch("/frontend-modules.json");
    if (res.ok) list = await res.json();
    else console.warn(`[module-loader] 清单请求异常：HTTP ${res.status}`);
  } catch (error) {
    log.error("读取前端模块清单失败（本次无模块装配）", {
      where: "module-loader.ts#loadModuleBundles",
      fields: { error: String(error) },
    });
    console.error("[module-loader] 读取前端模块清单失败（本次无模块装配）", error);
    return [];
  }

  const bundles: Bundle[] = [];
  for (const info of list) {
    try {
      if (info.css) await injectCssOnce(info.css);
      const mod = await import(/* @vite-ignore */ info.entry);
      if (mod?.default) {
        bundles.push(mod.default);
      } else {
        console.warn(`[module-loader] 模块 ${info.id} 产物缺少 default 导出，已跳过`);
      }
    } catch (error) {
      log.error(`模块 ${info.id} 加载失败`, {
        where: "module-loader.ts#loadModuleBundles",
        fields: { id: info.id, entry: info.entry, error: String(error) },
      });
      console.error(`[module-loader] 模块 ${info.id} 加载失败（已隔离）`, error);
    }
  }
  return bundles;
}

/**
 * 样式注入入口（幂等）：同一 URL 在页面生命周期内只注入一次。
 * 已落 DOM（含上一次 HMR 残留）或在途注入都会命中去重，直接返回。
 */
async function injectCssOnce(url: string): Promise<void> {
  if (injectedCss.has(url) || hasCssNode(url)) return;
  const pending = injectingCss.get(url);
  if (pending) return pending;
  const task = (async () => {
    await injectCssModule(url);
    injectedCss.add(url);
  })();
  injectingCss.set(url, task);
  try {
    await task;
  } finally {
    injectingCss.delete(url);
  }
}

/** head 里是否已有该 URL 的样式节点（<style data-module-css> / <link data-module-css|href>）。 */
function hasCssNode(url: string): boolean {
  if (typeof document === "undefined") return false;
  const attr = `data-module-css="${url}"`;
  const head = document.head;
  return Boolean(
    head.querySelector(`style[${attr}]`) ||
      head.querySelector(`link[${attr}]`) ||
      head.querySelector(`link[href="${url}"]`),
  );
}

/**
 * 为模块注入样式。
 * dev：Vite 会把 `.css` 请求转成 JS 模块（CSS HMR），直接 `fetch` / `<link>` 拿到的
 *   Content-Type 是 `text/javascript`，浏览器拒绝当样式表用 → 用 `?inline` 取回**真正的
 *   CSS 文本**，再内联 `<style>` 注入（这才生效）。
 * 生产：产物由宿主静态伺服（正确 MIME），直接 `<link>` 即可。
 */
async function injectCssModule(url: string): Promise<void> {
  if (import.meta.env.DEV) {
    try {
      const mod = await import(/* @vite-ignore */ url + "?inline");
      const text = (mod.default ?? "") as string;
      if (text && typeof document !== "undefined") {
        const style = document.createElement("style");
        style.setAttribute("data-module-css", url);
        style.textContent = text;
        document.head.appendChild(style);
        return;
      }
    } catch (error) {
      console.warn(`[module-loader] dev 注入模块样式失败，回落 <link>：${url}`, error);
    }
  }
  // 生产：宿主伺服的原始 CSS 文件，MIME 正确，直接用 <link>。
  injectCssLink(url);
}

/** 以 <link> 注入样式（按 href 去重，失败不阻断）。 */
function injectCssLink(href: string): void {
  if (typeof document === "undefined") return;
  if (document.head.querySelector(`link[href="${href}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.setAttribute("data-module-css", href);
  document.head.appendChild(link);
}

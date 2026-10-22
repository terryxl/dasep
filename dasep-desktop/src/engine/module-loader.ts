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
 */
import type { Bundle } from "dasep-common";
import { getDefaultLogger } from "dasep-common"

const log = getDefaultLogger("dasep-ui.module-loader");

/** 装配清单里的一条模块（entry/css 已是前端可访问的 URL）。 */
interface FrontendModuleInfo {
  id: string;
  entry: string;
  css?: string | null;
}

/**
 * 异步加载全部已装配模块的前端产物（先注入样式，再加载 bundle），返回 Bundle 列表。
 * 清单获取失败（dev server 未起 / 无配置）时返回空数组，壳照常启动、只是无模块装配。
 */
export async function loadModuleBundles(): Promise<Bundle[]> {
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
      if (info.css) await injectCssModule(info.css);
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
  document.head.appendChild(link);
}

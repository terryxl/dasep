/** 桌面窗口级能力（渲染侧）：与业务代码解耦，应用启动时一次性挂载。
 *
 * 后续窗口级扩展（原生菜单联动、托盘交互、单实例提示等）在此目录追加模块，并在 `setupDesktopBehaviors` 中注册。
 */
import { invoke } from "@tauri-apps/api/core";

/** 应用启动时挂载全部窗口级行为。 */
export function setupDesktopBehaviors(): void {
  disableDefaultContextMenu();
  lockSelectionShortcuts();
  blockFunctionKeys();
  routeExternalLinks();
  exposeOpenExternal();
  exposePathBridges();
}

/**
 * 把「开外链」挂到 window 上，给**模块前端**直接用。
 *
 * 为什么还要这一层：模块产物是动态装配的独立包，拿不到 `dasep-desktop` 的 import，
 * 只能靠 `<a target="_blank">` + 全局 click 兜底 —— 而那条兜底链一旦在某个容器里
 * 被 `stopPropagation` / 非 `<a>` 元素（按钮式链接）挡住就整条失效，表现就是「点了没反应」。
 * 组件里显式调用这个桥，永远走同一条壳命令。
 */
function exposeOpenExternal(): void {
  const w = window as unknown as Record<string, unknown>;
  // 常规入口：优先应用内分屏，其次系统浏览器
  w.__dasepOpenExternal = openExternal;
  // 强制系统浏览器（分屏头部「在系统浏览器打开」用），绕开分屏钩子避免自己套自己
  w.__dasepOpenExternalSystem = openInSystemBrowser;
}

/**
 * 把「打开本地路径」两个桥挂到 window 上，给**模块前端**用（产物页「打开 / 打开所在目录」）。
 *
 * - `__dasepRevealPath(path)`：资源管理器里**定位**（文件 → 所在目录中选中；目录 → 进入），
 *   Rust `reveal_path`（自带前台唤醒，见 src-tauri/src/desktop/reveal.rs）。
 * - `__dasepOpenPath(path)`：系统默认程序**打开**（双击语义；只收存在的本地路径），
 *   Rust `open_path`（见 src-tauri/src/desktop/open.rs）。
 *
 * 为什么挂桥：模块前端拿不到 `@tauri-apps/api`（独立构建、无该依赖），与 `__dasepOpenExternal`
 * 同一条约定。返回 `true/false` = 成败（Rust 报错时吞掉错误原文返回 false，调用方自行提示）。
 */
function exposePathBridges(): void {
  const w = window as unknown as Record<string, unknown>;
  w.__dasepRevealPath = async (path: string): Promise<boolean> => {
    try {
      await invoke<string>("reveal_path", { path });
      return true;
    } catch {
      return false;
    }
  };
  w.__dasepOpenPath = async (path: string): Promise<boolean> => {
    try {
      await invoke("open_path", { path });
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * 屏蔽鼠标右键：捕获阶段阻止 `contextmenu` 默认行为，
 * WebView（WebView2 / WKWebView）原生右键菜单将不再弹出。
 */
function disableDefaultContextMenu(): void {
  window.addEventListener(
    "contextmenu",
    (event) => event.preventDefault(),
    { capture: true },
  );
}

/**
 * 全局仅允许输入框 / [data-selectable] 区域（聊天历史）全选。
 * 其余位置 Ctrl/Cmd+A 一律拦截，保证全选不扩散到整个页面。
 */
function lockSelectionShortcuts(): void {
  window.addEventListener(
    "keydown",
    (event) => {
      const t = event.target as HTMLElement | null;
      const allowed =
        !!t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          !!t.closest("[data-selectable]"));
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && !allowed) {
        event.preventDefault();
      }
    },
    { capture: true },
  );
}

/** 屏蔽 F1-F12（帮助 / 刷新 / 全屏 / 开发者工具等系统快捷键）。 */
function blockFunctionKeys(): void {
  window.addEventListener(
    "keydown",
    (event) => {
      if (/^F\d{1,2}$/.test(event.key)) event.preventDefault();
    },
    { capture: true },
  );
}

/** 是否运行在 Tauri 壳里（纯浏览器 dev 时没有这个内部对象）。 */
function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * 外链一律交给系统浏览器。
 *
 * 根因：Tauri 的 WebView2 **不处理 `target="_blank"`** —— 新窗口请求默认被拒，于是
 * `<a target="_blank">` 在壳里点了毫无反应（同一页面在浏览器里是正常的）。也不能退化成
 * `location.href = url`：那会把整个 webview 导航到外站，不可逆。
 *
 * 挂 document 级捕获监听而不是逐个改组件：壳内所有前端（聊天 Markdown 链接、
 * 模块自己的外链、市场页）一次性都修好。
 */
function routeExternalLinks(): void {
  const handler = (event: MouseEvent): void => {
    // 用 composedPath 找锚点：目标可能是锚点里的 <img>/<svg>/文本节点，
    // 甚至带自己的 shadow root（此时 event.target 已被重定向，closest 找不到）。
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    let anchor: HTMLAnchorElement | null = null;
    for (const node of path) {
      if (node instanceof HTMLAnchorElement) {
        anchor = node;
        break;
      }
    }
    if (anchor === null) {
      const el = event.target as HTMLElement | null;
      anchor = (el?.closest?.("a[href]") as HTMLAnchorElement | null) ?? null;
    }
    if (anchor === null) return;
    const href = anchor.getAttribute("href") ?? "";
    // 只接管真正的外链：站内相对路径（/api/...、#anchor）继续走默认行为。
    if (!/^(?:https?:)?\/\//i.test(href) && !/^mailto:/i.test(href)) return;
    // 浏览器里**不要拦**：原生导航最稳。拦下来改 window.open 反而会被弹窗拦截器挡掉，
    // 表现就是「点了没反应」。（壳里没得选，WebView2 不处理 target=_blank。）
    if (!inTauri()) return;
    // 组件自己处理（要顺带出提示 / 做埋点）：这里别抢，否则同一次点击会开两次。
    if (anchor.closest('[data-dasep-external="self"]') !== null) return;
    event.preventDefault();
    let abs = href;
    try {
      abs = new URL(href, location.href).toString();
    } catch {
      /* 解析失败就用原样串 */
    }
    void openExternal(abs);
  };
  window.addEventListener("click", handler, { capture: true });
  // 中键也算「打开」：壳里同样被拦，统一交给系统浏览器。
  window.addEventListener("auxclick", handler as unknown as EventListener, { capture: true });
}

/** 打开外链：**优先应用内右侧分屏**，没人接管才交给系统浏览器。
 *
 * 为什么不再直接甩给系统浏览器：壳里那条交接（Rust `open_external`）在部分 Windows
 * 环境会「调用返回成功、浏览器没打开」；聊天页挂一个 `__dasepOpenInSplit` 钩子后，
 * 链接就在应用内分屏渲染，点了必然有反馈。模块前端/其它页面没有这个钩子时，
 * 自动退回原来的系统浏览器路径。
 *
 * 返回 `true` = 已经被某个通道接走；`false` = 全都失败（此时链接已进剪贴板）。
 */
export async function openExternal(url: string): Promise<boolean> {
  // 1) 应用内分屏（聊天页在挂载期间注册）
  const inSplit = (window as unknown as { __dasepOpenInSplit?: (u: string) => boolean })
    .__dasepOpenInSplit;
  if (typeof inSplit === "function") {
    try {
      if (inSplit(url) === true) return true;
    } catch (err) {
      console.warn("[dasep] 分屏打开失败，退回系统浏览器", err);
    }
  }
  // 2) 系统浏览器（原路径）
  return openInSystemBrowser(url);
}

/** 强制用系统浏览器打开（跳过应用内分屏）。分屏头部的「在系统浏览器打开」用它。 */
export async function openInSystemBrowser(url: string): Promise<boolean> {
  if (!inTauri()) {
    const win = window.open(url, "_blank", "noopener,noreferrer");
    if (win !== null) return true;
    return copyToClipboard(url);
  }
  try {
    await invoke("open_external", { url });
    return true;
  } catch (err) {
    // 旧壳没有该命令（release 包早于命令加入）/ 命令报错：先退回 window.open，
    // 再不行就把链接塞进剪贴板，用户能自己粘到浏览器。
    console.warn("[dasep] open_external 失败，尝试退化路径", err);
    try {
      const win = window.open(url, "_blank", "noopener,noreferrer");
      if (win !== null) return true;
    } catch {
      /* WebView2 下通常抛/返回 null */
    }
    return copyToClipboard(url);
  }
}

async function copyToClipboard(url: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(url);
    // 给一句可见反馈：壳里「点了没反应」是最难查的故障。
    const { toast } = await import("@dasep-ai/component");
    toast("浏览器没能拉起，链接已复制，粘贴到地址栏即可打开", { kind: "info" });
  } catch {
    /* 剪贴板也不可用：静默失败，调用方会退回自己的提示 */
  }
  return false;
}

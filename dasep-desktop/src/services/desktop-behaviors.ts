/** 桌面窗口级能力（渲染侧）：与业务代码解耦，应用启动时一次性挂载。
 *
 * 后续窗口级扩展（原生菜单联动、托盘交互、单实例提示等）在此目录追加模块，并在 `setupDesktopBehaviors` 中注册。
 */

/** 应用启动时挂载全部窗口级行为。 */
export function setupDesktopBehaviors(): void {
  disableDefaultContextMenu();
  lockSelectionShortcuts();
  blockFunctionKeys();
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
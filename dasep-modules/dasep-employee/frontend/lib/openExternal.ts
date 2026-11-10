/**
 * 打开外链（浏览器 / 桌面壳统一入口）。
 *
 * 为什么模块里需要这个：壳的 WebView2 **不处理 `target="_blank"`**，新窗口请求被静默拒掉，
 * 于是「点此用浏览器打开」这种链接在壳里点了毫无反应。壳虽然挂了全局 click 兜底
 * （`dasep-desktop/src/services/desktop-behaviors.ts` 的 routeExternalLinks），但那条链
 * 依赖「事件能冒到 window 且目标能解析回 <a>」—— 弹层里一旦有 stopPropagation、
 * 或者干脆写成按钮，就整条失效。组件显式走这个函数最稳。
 *
 * 桥：壳在启动时把 `window.__dasepOpenExternal(url)` 挂出来（走 Rust 的 open_external
 * 命令 → 系统默认浏览器）。拿不到桥（纯浏览器调试 / 老壳）时退回 `window.open`。
 */

type OpenExternalBridge = (url: string) => Promise<boolean>;

/** `true` = 已交给浏览器；`false` = 打开失败（此时链接已尽力复制到剪贴板）。 */
export type OpenExternalResult = 'opened' | 'copied' | 'failed';

function bridge(): OpenExternalBridge | null {
  const fn = (window as unknown as Record<string, unknown>).__dasepOpenExternal;
  return typeof fn === 'function' ? (fn as OpenExternalBridge) : null;
}

/** 是否在桌面壳里（有壳桥 = 在壳里）。**浏览器里应当直接放行原生 `<a target="_blank">`**。 */
export function hasShellBridge(): boolean {
  return bridge() !== null;
}

export async function openExternalLink(url: string): Promise<OpenExternalResult> {
  const target = url.trim();
  if (target === '') return 'failed';

  const viaShell = bridge();
  if (viaShell !== null) {
    try {
      const opened = await viaShell(target);
      if (opened) return 'opened';
      return await copy(target);
    } catch {
      /* 桥本身抛错（老壳命令缺失等）→ 继续走下面的退化路径 */
    }
  }

  // 没有壳桥（普通浏览器）：**不自己开窗**，直接让原生 <a> 默认行为去导航 ——
  // window.open 会吃弹窗拦截（Firefox 默认拦），表现就是「点了没反应」。
  // 走到这里说明调用方没放行默认行为，那就只能兜底复制链接。
  return await copy(target);
}

/**
 * 强制用系统浏览器打开（跳过应用内分屏）。
 *
 * 为什么要单独一个：壳的 `openExternal` 会**先问分屏钩子**，分屏一旦接手就返回 true、
 * 屏幕上只是多了个右侧分栏，浏览器根本没起来 —— 对「扫码页」这类必须去浏览器的链接，
 * 表现就是「点了没反应」。壳同时挂了 `__dasepOpenExternalSystem`（强制浏览器），这里优先用它。
 */
export async function openExternalInBrowser(url: string): Promise<OpenExternalResult> {
  const target = url.trim();
  if (target === '') return 'failed';
  const sys = (window as unknown as Record<string, unknown>).__dasepOpenExternalSystem;
  if (typeof sys === 'function') {
    try {
      const opened = await (sys as OpenExternalBridge)(target);
      if (opened) return 'opened';
      return await copy(target);
    } catch {
      /* 老壳没有这条桥 → 退回通用桥 */
    }
  }
  return await openExternalLink(target);
}

async function copy(text: string): Promise<OpenExternalResult> {
  try {
    await navigator.clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}

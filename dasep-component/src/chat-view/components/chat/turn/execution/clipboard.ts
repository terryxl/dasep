/**
 * 执行块专用剪贴板工具 —— 所有展示块的「复制」共用，避免各自写一份会抛的
 * `navigator.clipboard?.writeText(x).then(...)`（clipboard 缺失时是 `undefined.then`）。
 *
 * 不抛异常：非安全上下文 / Tauri 回退 `document.execCommand`，两者都失败返回 false，
 * 由调用方显示「复制失败」。临时 textarea 用 finally 摘除，不会留隐形 DOM。
 */
export async function copyText(text: string): Promise<boolean> {
  if (text === "") return false;
  try {
    const clipboard = typeof navigator === "undefined" ? null : navigator.clipboard;
    if (clipboard) {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 落到下面的 legacy 路径 */
  }
  let ta: HTMLTextAreaElement | null = null;
  try {
    if (typeof document === "undefined") return false;
    ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (ta !== null && ta.parentNode !== null) ta.parentNode.removeChild(ta);
  }
}

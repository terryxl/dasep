import type { MouseEvent } from "react";

/**
 * 整框点击 → 弹出原生日期 / 时间选择器。
 * datetime-local / time / date 等输入框在 Chromium（含 Tauri WebView2）都支持
 * `showPicker()`；点击输入框任意位置（不限于右侧小图标）即可弹出系统日历/时间面板。
 * 失败（不支持或当前不可用）时保持浏览器默认行为（聚焦）。
 */
export function openNativePicker(e: MouseEvent<HTMLInputElement>) {
  const el = e.currentTarget;
  try {
    el.showPicker?.();
  } catch {
    /* 忽略：继续默认聚焦行为 */
  }
}
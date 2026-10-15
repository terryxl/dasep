import { useSyncExternalStore } from "react";
import { getToastSnapshot, subscribeToasts, type ToastItem } from "../store/toastStore";

/**
 * 订阅全局提示列表（toastStore 单例）。
 * 引用随变更刷新——`<Toaster />` 用它渲染居中上方的提示浮层。
 */
export function useToasts(): ToastItem[] {
  return useSyncExternalStore(subscribeToasts, getToastSnapshot, getToastSnapshot);
}

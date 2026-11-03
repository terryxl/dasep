/**
 * Toast —— 全局通用「提示层」数据源（居中上方浮层，默认 5 秒后自动消失）。
 *
 * 实现：**模块级单例 + 订阅**（`useToasts` 走 `useSyncExternalStore`）。任意位置
 * （组件 / 数据层 / 事件回调）直接调 `toast(...)` 即可弹出一条；全局唯一的
 * `<Toaster />`（App 根渲染一次）订阅并渲染同一份列表——不引入 Context，避免
 * 深层组件拿不到派发函数。
 *
 * 与业务解耦：store 只管「有哪些提示、何时消失」，样式与图标见 components/Toaster.tsx。
 */

import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

/** 提示类型：info 普通 / success 成功 / error 错误（决定图标与配色）。 */
export type ToastKind = "info" | "success" | "error";

/** 提示右侧的可选动作按钮（如「撤销」）。 */
export interface ToastAction {
  /** 按钮文案，如「撤销」。 */
  label: string;
  /** 点击回调；点完自动关闭本条提示。 */
  onClick: () => void;
}

/** 一条提示。 */
export interface ToastItem {
  /** 自增 id（React key 与手动关闭用）。 */
  id: number;
  /** 提示正文。 */
  message: string;
  /** 提示类型。 */
  kind: ToastKind;
  /** 存活时长（ms）；0 = 常驻（需手动关闭）。 */
  duration: number;
  /** 可选动作按钮（如「撤销」）。 */
  action?: ToastAction;
}

/** `toast()` 的可选参数。 */
export interface ToastOptions {
  /** 类型，默认 `info`。 */
  kind?: ToastKind;
  /** 存活时长（ms），默认 5000；传 0 表示常驻。 */
  duration?: number;
  /** 可选动作按钮（如「撤销」）。 */
  action?: ToastAction;
}

/** 默认存活时长：5 秒。 */
const DEFAULT_DURATION = 5000;

const log = getDefaultLogger('dasep-ui.toast')

let items: ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅提示列表变更（供 useToasts）。 */
export function subscribeToasts(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前提示列表快照（引用随变更刷新，供 useSyncExternalStore）。 */
export function getToastSnapshot(): ToastItem[] {
  return items;
}

/** 关闭一条提示（到点自动关闭，或点 ✕ 手动关闭）。 */
export function dismissToast(id: number): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  if (!items.some((t) => t.id === id)) return;
  items = items.filter((t) => t.id !== id);
  emit();
}

/**
 * 弹出一条提示（默认居中上方、5 秒后自动消失）。
 *
 * @param message - 提示正文。
 * @param opts - 类型与存活时长；`duration: 0` 表示常驻。
 * @returns 提示 id，可用于手动 `dismissToast`。
 */
export function toast(message: string, opts: ToastOptions = {}): number {
  const id = ++seq;
  const duration = opts.duration ?? DEFAULT_DURATION;
  const kind = opts.kind ?? "info";
  items = [...items, { id, message, kind, duration, action: opts.action }];
  emit();
  if (kind === "error") {
    log.info("弹出错误提示", {
      op: "toast",
      where: "store/toastStore.ts#toast",
      fields: { id, kind, message: sanitizeValue(message) },
    });
  }
  if (duration > 0) {
    timers.set(
      id,
      setTimeout(() => dismissToast(id), duration),
    );
  }
  return id;
}

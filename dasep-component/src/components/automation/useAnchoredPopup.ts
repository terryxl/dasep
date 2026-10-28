import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

const GAP = 4;
const EDGE = 8;

export type PopupDir = "up" | "down";
export type PopupAlign = "left" | "right";

function place(
  anchor: HTMLElement,
  popup: HTMLElement,
  dir: PopupDir,
  align: PopupAlign,
): { top: number; left: number } {
  const a = anchor.getBoundingClientRect();
  const w = popup.offsetWidth;
  const h = popup.offsetHeight;

  const roomAbove = a.top - GAP - EDGE;
  const roomBelow = window.innerHeight - a.bottom - GAP - EDGE;
  // 先按 dir 取默认（up = 面板底缘对着控件顶缘向上；down = 面板顶缘对着控件底缘向下），
  // 空间不够再向反方向翻，仍不够则夹进视口。
  let rawTop;
  if (dir === "up") {
    rawTop = h > roomAbove && roomBelow > roomAbove ? a.bottom + GAP : a.top - GAP - h;
  } else {
    rawTop = h > roomBelow && roomAbove > roomBelow ? a.top - GAP - h : a.bottom + GAP;
  }
  const top = Math.max(EDGE, Math.min(rawTop, window.innerHeight - EDGE - h));

  // 水平：align "right" = 面板右缘贴控件右缘；align "left" = 面板左缘贴控件左缘（向右展开）。
  // 窄控件 + 宽面板时 align "left" 才不会向左溢出容器往更左跑。
  const rawLeft = align === "right" ? a.right - w : a.left;
  const left = Math.max(EDGE, Math.min(rawLeft, window.innerWidth - EDGE - w));
  return { top, left };
}

/**
 * useAnchoredPopup —— 表单字段「控件 → 弹出层」的共用定位 + 关闭逻辑。
 *
 * 弹出层以 fixed 定位挂在控件上，不受外滚容器 overflow 裁切。
 * - dir：默认 "up"（面板底缘对着控件顶缘、向上展开 = 「右上」习惯）；
 *        "down" 为常规下拉（顶缘对着控件底缘向下展开）。
 * - align：默认 "right"（面板右缘贴控件右缘）；"left" 让面板左缘贴控件左缘、向右展开，
 *   适合锚点是很窄的胶囊控件时防止弹层向左溢出。
 * 关闭：点弹出层控件以外的外部区域、Esc、或 `onClose`。Esc 用 `stopImmediatePropagation`
 * 截断——避免连带关掉所在弹窗（编辑弹层自己的 Esc 也监听在 window 捕获阶段，注册更晚，会被打断）。
 */
export function useAnchoredPopup(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  opts: { dir?: PopupDir; align?: PopupAlign; matchAnchorWidth?: boolean } = {},
) {
  const { dir = "up", align = "right", matchAnchorWidth = false } = opts;
  const popupRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    const update = () => {
      const popup = popupRef.current;
      if (popup) setPos(place(anchor, popup, dir, align));
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, anchorRef, dir, align]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popupRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [open, anchorRef, onClose]);

  // 面板宽度对齐触发器（matchAnchorWidth）：下拉层与下拉框同宽。
  // 用触发器实时宽度给面板定宽，并覆盖 .panel 的 min/max-width，保证精确一致。
  const anchorEl = anchorRef.current;
  const matchW =
    matchAnchorWidth && anchorEl && anchorEl.offsetWidth > 0
      ? anchorEl.offsetWidth
      : undefined;
  const popupStyle: CSSProperties = {
    position: "fixed",
    top: pos ? pos.top : 0,
    left: pos ? pos.left : 0,
    visibility: pos ? "visible" : "hidden",
    ...(matchW !== undefined
      ? { width: matchW, minWidth: matchW, maxWidth: matchW }
      : {}),
  };

  return { popupRef, popupStyle };
}
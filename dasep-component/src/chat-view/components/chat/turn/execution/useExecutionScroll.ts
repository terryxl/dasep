/**
 * 执行块展开区的**限高滚动 + 自动跟随** —— 对齐 DSH
 * `ui-chat/src/client/chat/use-process-scroll.ts` + `ChatGroupSeat.module.css`
 * （`.body { max-height: min(400px, 50vh); overflow-y: auto; scrollbar-gutter: stable }`）。
 *
 * 要点：
 *  - 执行中内容持续增长时自动贴底（模型一直在跑，用户要看最新一步）；
 *  - 用户一旦往上翻（滚轮 / 拖动滚动条 / PageUp），立即停止跟随，不把视图抢回去；
 *  - 重新滚回底部（距底 ≤ 24px）自动恢复跟随；
 *  - 历史轮用户手动展开时定位到**顶部**（从第一步看起），执行中展开定位到**底部**。
 *
 * 与 DSH 的差异：DSH 用 useScrollFollow 做平滑动画跟随，这里没有动画，
 * 直接同步 scrollTop —— 执行块内容是逐事件追加的，同步贴底更稳、不会和动画抢位置。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";

export interface ScrollEdges {
  readonly canScrollUp: boolean;
  readonly canScrollDown: boolean;
}

const AT_REST: ScrollEdges = { canScrollUp: false, canScrollDown: false };
/** 距底多少像素内视为「贴底」（DSH useScrollFollow 的容差量级）。 */
const BOTTOM_TOLERANCE_PX = 24;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export interface ExecutionScroll {
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly edges: ScrollEdges;
  readonly events: {
    readonly onScroll: () => void;
    readonly onWheel: () => void;
    readonly onTouchStart: () => void;
    readonly onPointerDown: () => void;
    readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  };
}

export function useExecutionScroll(open: boolean, followBottom: boolean): ExecutionScroll {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef<boolean>(true);
  const [edges, setEdges] = useState<ScrollEdges>(AT_REST);

  const sync = useCallback((): void => {
    const body = bodyRef.current;
    if (body === null) return;
    const floor = Math.max(0, body.scrollHeight - body.clientHeight);
    const top = body.scrollTop;
    followingRef.current = floor - top <= BOTTOM_TOLERANCE_PX;
    const next: ScrollEdges = { canScrollUp: top > 1, canScrollDown: top < floor - 1 };
    setEdges((prev) =>
      prev.canScrollUp === next.canScrollUp && prev.canScrollDown === next.canScrollDown ? prev : next,
    );
  }, []);

  /** 内容增长时贴底（只在「跟随中」生效，不抢用户手动上滚的位置）。 */
  const follow = useCallback((): void => {
    const body = bodyRef.current;
    if (body === null || !followingRef.current) return;
    body.scrollTop = body.scrollHeight;
    sync();
  }, [sync]);

  // 展开瞬间定位：执行中贴底看最新一步，历史轮从顶部开始。
  useLayoutEffect(() => {
    if (!open) return;
    const body = bodyRef.current;
    if (body === null) return;
    followingRef.current = followBottom;
    body.scrollTop = followBottom ? body.scrollHeight : 0;
    sync();
  }, [open, followBottom, sync]);

  // 内容尺寸变化（新工具行追加 / 流式正文增长 / 展开卡片）时维持跟随。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!open || body === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => follow());
    observer.observe(body);
    if (content !== null) observer.observe(content);
    return () => observer.disconnect();
  }, [open, follow]);

  const interrupt = useCallback((): void => {
    // 无平滑动画可打断；位置采样（onScroll）会在下一帧决定是否继续跟随。
    sync();
  }, [sync]);

  const events = useMemo(() => ({
    onScroll: sync,
    onWheel: interrupt,
    onTouchStart: interrupt,
    onPointerDown: interrupt,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>): void => {
      if (!event.defaultPrevented && SCROLL_KEYS.has(event.key)) interrupt();
    },
  }), [interrupt, sync]);

  return { bodyRef, contentRef, edges, events };
}

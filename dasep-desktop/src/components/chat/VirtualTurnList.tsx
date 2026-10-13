import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Turn } from "./turn/useTurns";

/** 暴露给父级的命令式句柄（引用跳转用）。 */
export interface VirtualTurnListHandle {
  scrollToIndex(index: number, opts?: { align?: "start" | "center" | "end" }): void;
}

interface Props {
  items: Turn[];
  /** 渲染单个轮次（user + ai 消息）；由父级传入，复用现有 MessageRow 逻辑。 */
  renderItem: (turn: Turn, index: number) => ReactNode;
  /** 外层滚动容器类名（通常复用 chat.history 的滚动/布局样式）。 */
  className?: string;
  dataSelectable?: boolean;
  /** 把内部滚动元素交给父级（setBox），复用其 onScroll / 贴底 / jump 逻辑。 */
  onScrollElementReady?: (el: HTMLDivElement | null) => void;
  /** 暴露 scrollToIndex 给父级（引用跳转）。 */
  exposeHandle?: (h: VirtualTurnListHandle | null) => void;
  /** 列表底部内容（如错误态 / 空态），复刻原 chat.histState 在消息列底部的位置。 */
  footer?: ReactNode;
}

// 复刻 .msgList 的消息列布局：最大宽度居中 + 左右内边距，让虚拟列表视觉与原全量渲染一致。
const COLUMN_STYLE: CSSProperties = {
  width: "min(100%, var(--chat-col, 1180px))",
  margin: "0 auto",
  padding: "0 var(--chat-pad, 16px)",
  position: "relative",
};

// 复刻 .msgList / .histIn 的 gap:40px（turn 之间的间距）。虚拟项绝对定位不受 flex gap 影响，
// 故改成给每个 turn 包裹层加 paddingBottom；最后一条不加，避免底部多 40px 空白。
const TURN_GAP = 40;

/**
 * 消息列表虚拟容器（P0-1，@tanstack/react-virtual）。常驻开启，无开关。
 *
 * 关键点：
 *  - 按「轮次（turn）」虚拟化，动态高度由 `measureElement` 自动测量；
 *  - 内部滚动元素通过 `onScrollElementReady` 交给父级 `setBox`，
 *    父级既有的 `onScroll`（nearBottom）、贴底、引用跳转全部复用；
 *  - 列布局（最大宽度居中 / 左右内边距 / turn 间距）复刻原 `.msgList`，保证视觉一致；
 *  - prepend（加载更早消息）后用 totalSize 差值补偿滚动位置，避免视觉跳动
 *    （动态高度下为近似补偿，精确锚定待桌面端验证）。
 */
export default function VirtualTurnList({
  items,
  renderItem,
  className,
  dataSelectable,
  onScrollElementReady,
  exposeHandle,
  footer,
}: Props) {
  const parentRef = useRef<HTMLDivElement | null>(null);

  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 360,
    overscan: 8,
    getItemKey: (index) =>
      items[index]?.userMsg?.id ?? items[index]?.aiMsg?.id ?? index,
  });

  // 把内部滚动元素交给父级（复用 onScroll / 贴底 / jump）。
  useLayoutEffect(() => {
    onScrollElementReady?.(parentRef.current);
    return () => onScrollElementReady?.(null);
  }, [onScrollElementReady]);

  // 暴露 scrollToIndex 给父级（引用跳转）。
  useEffect(() => {
    exposeHandle?.({
      scrollToIndex: (index, opts) => rowVirtualizer.scrollToIndex(index, opts),
    });
    return () => exposeHandle?.(null);
  }, [exposeHandle, rowVirtualizer]);

  // prepend 锚定：头部加载更早消息后补偿滚动位置，避免视觉跳动。
  // 动态高度下用 totalSize 差值近似补偿，精确锚定待桌面端验证。
  const prevTotalRef = useRef(0);
  const prevLenRef = useRef(items.length);
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (el && items.length > prevLenRef.current) {
      const newTotal = rowVirtualizer.getTotalSize();
      const delta = newTotal - prevTotalRef.current;
      if (delta > 0) el.scrollTop += delta;
    }
    prevLenRef.current = items.length;
    prevTotalRef.current = rowVirtualizer.getTotalSize();
  });

  const virtualItems = rowVirtualizer.getVirtualItems();

  return (
    <div
      ref={parentRef}
      className={className}
      data-selectable={dataSelectable ? "" : undefined}
    >
      <div
        style={{
          ...COLUMN_STYLE,
          height: rowVirtualizer.getTotalSize(),
          flexShrink: 0,
        }}
      >
        {virtualItems.map((vi) => {
          const isLast = vi.index === items.length - 1;
          return (
            <div
              key={vi.key}
              data-index={vi.index}
              ref={rowVirtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                paddingBottom: isLast ? 0 : TURN_GAP,
                transform: `translateY(${vi.start}px)`,
              }}
            >
              {renderItem(items[vi.index], vi.index)}
            </div>
          );
        })}
      </div>
      {footer != null && <div style={COLUMN_STYLE}>{footer}</div>}
    </div>
  );
}

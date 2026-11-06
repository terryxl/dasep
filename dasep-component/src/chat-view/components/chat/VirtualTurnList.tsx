import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

/** 暴露给父级的命令式句柄（引用跳转用）。 */
export interface VirtualTurnListHandle {
  scrollToIndex(index: number, opts?: { align?: "start" | "center" | "end" }): void;
}

interface Props<T> {
  items: T[];
  /** 渲染单个项（轮次 / 压缩摘要块等）；由父级传入，复用现有 MessageRow 逻辑。 */
  renderItem: (item: T, index: number) => ReactNode;
  /** 项的稳定 key（虚拟列表内部用作 React key + 锚定）。 */
  getItemKey: (item: T, index: number) => string | number;
  /** 外层滚动容器类名（通常复用 chat.history 的滚动/布局样式）。 */
  className?: string;
  dataSelectable?: boolean;
  /** 把内部滚动元素交给父级（setBox），复用其 onScroll / 贴底 / jump 逻辑。 */
  onScrollElementReady?: (el: HTMLDivElement | null) => void;
  /** 暴露 scrollToIndex 给父级（引用跳转）。 */
  exposeHandle?: (h: VirtualTurnListHandle | null) => void;
  /** 列表底部内容（如错误态 / 空态），复刻原 chat.histState 在消息列底部的位置。 */
  footer?: ReactNode;
  /**
   * 「贴底态」引用（父级的 nearBottom）：为 true 时，内容总高度变化（动态测量 / 图片等
   * 异步撑高）后自动把视口补回底部。
   *
   * 必要性：虚拟列表按 estimateSize 估算总高，首帧 `scrollTop = scrollHeight` 只到「估算底部」；
   * 真实高度比估算高时（长回答 / 代码块），测量完成后实际底部更靠下 → 打开会话会停在中间。
   * 传 ref 而非 boolean：RO 回调里读最新值，且切换贴底态不触发重渲染。
   */
  stickToBottomRef?: { current: boolean };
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
 *  - prepend（加载更早消息）/ 长轮次折叠展开导致上方高度变化时，用 key 锚定精确复位视口，
 *    不丢滚动位置（仅用户未主动滚动时补偿，不与用户滚动 / 程序化跳转打架）。
 */
export default function VirtualTurnList<T>({
  items,
  renderItem,
  getItemKey,
  className,
  dataSelectable,
  onScrollElementReady,
  exposeHandle,
  footer,
  stickToBottomRef,
}: Props<T>) {
  const parentRef = useRef<HTMLDivElement | null>(null);

  const getItemKeyFn = (index: number): string | number => getItemKey(items[index], index);

  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 360,
    overscan: 8,
    getItemKey: getItemKeyFn,
  });

  // 精确锚定：任何导致「上方内容高度变化」的操作都保持视口稳定。
  //  - prepend（加载更早消息）：用总高度差近似补偿滚动位置（足够，保留原逻辑）。
  //  - 折叠/展开/动态重测引起的上方高度变化：按顶项 start 位移精确补偿。
  // 两种补偿都只在用户未主动滚动（scrollTop 与记录值一致）时生效，
  // 避免与用户滚动 / 程序化跳转（scrollToIndex / 贴底）打架。
  const anchorRef = useRef<{
    key: string; start: number; scrollTop: number; len: number; totalSize: number;
  } | null>(null);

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

  // 精确锚定：prepend 用总高度差近似补偿 + 上方高度变化（折叠/展开/重测）按顶项位移补偿。
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const vis = rowVirtualizer.getVirtualItems();
    const prev = anchorRef.current;
    // (1) prepend：前面插入更早消息，用总高度差近似补偿滚动位置。
    if (prev && items.length > prev.len) {
      const delta = rowVirtualizer.getTotalSize() - prev.totalSize;
      if (delta > 0) el.scrollTop += delta;
    }
    // (2) 上方高度变化（折叠/展开/动态重测）：顶项 key 未变且用户未滚动时，按位移补偿。
    if (
      prev && vis.length > 0 &&
      String(vis[0].key) === prev.key &&
      Math.abs(el.scrollTop - prev.scrollTop) < 2
    ) {
      const delta = vis[0].start - prev.start;
      if (Math.abs(delta) > 0.5) el.scrollTop += delta;
    }
    // 记录本次提交的锚点。
    if (vis.length > 0) {
      const first = vis[0];
      anchorRef.current = {
        key: String(first.key),
        start: first.start,
        scrollTop: el.scrollTop,
        len: items.length,
        totalSize: rowVirtualizer.getTotalSize(),
      };
    }
  });

  // 贴底态下按「内容总高度变化」持续补底。
  // 为什么必须补：虚拟列表首帧只到**估算底部**（height = estimateSize × count）；真实高度
  // 比估算高时（长回答 / 代码块 / 数学块 / 异步加载的图片），测量完成后实际底部更靠下，
  // 而父级只在 `messages` 变化时才贴底 → 打开会话会停在中间。RO 观察内层 sizer（总高度），
  // 变化且当前处于贴底态 → 补回底部；用户向上滚动后 stick 转 false，不再抢滚动。
  const sizerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = parentRef.current;
    const sizer = sizerRef.current;
    if (!el || !sizer || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!stickToBottomRef?.current) return;
      // 已在底部（±1px）不写 scrollTop：避免无谓写入与 RO 回环。
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return;
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(sizer);
    return () => ro.disconnect();
  }, [stickToBottomRef]);

  const virtualItems = rowVirtualizer.getVirtualItems();

  return (
    <div
      ref={parentRef}
      className={className}
      data-selectable={dataSelectable ? "" : undefined}
    >
      <div
        ref={sizerRef}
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
                // 用 top 而非 transform 定位：祖先一旦有 transform，就会成为内部
                // `position: fixed` 浮层的包含块 —— 消息操作行的「…」菜单 / 标签选择
                // 用视口坐标定位，会被算到离屏的行上（点在聊天里「弹出层不显示」）。
                position: "absolute",
                top: vi.start,
                // 绝对定位以「填充盒」为包含块 → left/right 必须显式让出 --chat-pad，
                // 否则 width:100% 会连左右内边距一起占满，使历史比输入框宽 2×--chat-pad。
                left: "var(--chat-pad, 16px)",
                right: "var(--chat-pad, 16px)",
                paddingBottom: isLast ? 0 : TURN_GAP,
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

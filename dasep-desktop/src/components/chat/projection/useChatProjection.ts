/**
 * useChatProjection —— 投影层的 React 接线（P0-A）。
 *
 * 输入是 useChatSession 暴露的事件数组（引用稳定：只在 durable 事件 / snapshot /
 * 翻页提交时换新引用，流式正文帧不触发），useMemo 内做纯折叠 + 跨次对象复用
 * （projectChat 的 prev 参数）：历史轮引用稳定 → 下游 ExecutionBlock / 工具卡片
 * 的 React.memo 生效，流式期间只有活跃轮重渲染。
 */
import { useMemo, useRef } from "react";
import { projectChat, type ChatProjection, type ProjectionEvent } from "./chatProjection";

/**
 * 把会话事件流投影为轮次节点树。
 *
 * @param events - useChatSession 的 `events`（升序原始事件 record；空数组安全）。
 * @returns 轮次投影（`turns` + `runningIndex`）。
 */
export function useChatProjection(events: readonly ProjectionEvent[]): ChatProjection {
  const prevRef = useRef<ChatProjection | null>(null);
  return useMemo(() => {
    const next = projectChat(events, prevRef.current?.turns);
    prevRef.current = next;
    return next;
  }, [events]);
}

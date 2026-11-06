/**
 * 实时活动标题的**最短停留**稳定器 —— 对齐 DSH
 * `ui-chat/src/client/chat/ChatGroupSeat.tsx#useStableLiveProcessTitle`。
 *
 * 流式期间每个 token 都可能改变「正在运行命令 · xxx」的 detail，若不做最小停留，
 * 头行会疯狂闪烁、文字宽度一直跳。DSH 的做法是：一条标题至少停留
 * PROCESS_TITLE_MINIMUM_MS(150ms)，期间攒着最新值，到点再一次性提交。
 *
 * active=false（本轮结束 / 历史轮）直接透传 desired（通常是 null），
 * 头行立刻恢复「思考执行 · 共用时 …」完成态，不留上一轮的命令残影。
 */
import { useEffect, useRef, useState } from "react";
import type { LiveActivity } from "./activity.ts";

/** 与 DSH PROCESS_TITLE_MINIMUM_MS 同值。 */
export const LIVE_ACTIVITY_MIN_MS = 150;

function same(left: LiveActivity | null, right: LiveActivity | null): boolean {
  if (left === null || right === null) return left === right;
  return left.kind === right.kind
    && left.label === right.label
    && left.detail === right.detail
    && left.preparing === right.preparing;
}

export function useLiveActivity(desired: LiveActivity | null, active: boolean): LiveActivity | null {
  const [displayed, setDisplayed] = useState<LiveActivity | null>(desired);
  const displayedRef = useRef<LiveActivity | null>(displayed);
  const desiredRef = useRef<LiveActivity | null>(desired);
  const displayedAtRef = useRef<number>(Date.now());
  const activeRef = useRef<boolean>(active);

  useEffect(() => {
    desiredRef.current = desired;
    const justActivated = active && !activeRef.current;
    activeRef.current = active;

    if (!active) {
      // 完成态：清空内部态，下一轮重新执行时不会闪出旧命令。
      displayedRef.current = null;
      setDisplayed(null);
      return;
    }
    if (justActivated) {
      // 新一轮首帧立即亮出当前活动，不套 150ms 延迟。
      displayedRef.current = desired;
      displayedAtRef.current = Date.now();
      setDisplayed(desired);
      return;
    }
    if (same(desired, displayedRef.current)) return;

    const remaining = LIVE_ACTIVITY_MIN_MS - (Date.now() - displayedAtRef.current);
    const commit = (): void => {
      const next = desiredRef.current;
      displayedRef.current = next;
      displayedAtRef.current = Date.now();
      setDisplayed(next);
    };
    if (remaining <= 0) {
      commit();
      return;
    }
    const timer = window.setTimeout(commit, remaining);
    return () => window.clearTimeout(timer);
    // 依赖用字段值而不是对象本身：liveActivityOf 每次返回新对象，
    // 直接依赖对象会让这个 effect 每帧都跑并重排定时器。
  }, [active, desired?.kind, desired?.label, desired?.detail, desired?.preparing]);

  return active ? displayed : desired;
}

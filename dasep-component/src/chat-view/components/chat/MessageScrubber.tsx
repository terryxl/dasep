import { useCallback, useLayoutEffect, useState } from "react";
import type { RefObject } from "react";
import chat from "../../styles/chat.module.scss";
import { tagColorVar, type ChatTag } from "../../store/chatTags";
import type { ChatMessage } from "./useChatSession";
import { getDefaultLogger } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.message-scrubber")

/**
 * MessageScrubber —— 聊天历史左侧的「滚动指示条」（完全独立组件）。
 *
 * 在消息区左边缘浮出一列灰色横线，每条横线对应一条消息（用户提问 / 模型回答）：
 *  - 悬停：tooltip 显示该消息正文（提问或回答），title 原生呈现；
 *  - 点击：把历史滚动到该消息；
 *  - 着色：若该消息（messageId 已定稿）设置了标签，横线用**第一个标签的颜色**；
 *    未设标签保持灰色。
 *
 * 与宿主解耦：不直接访问 ChatHistory 内部状态，只通过 props 拿
 * `messages` / `tagsById`（消息标签，由 ChatHistory 维护）/ `tagOptions` / `containerRef`；
 * 消息的 DOM 位置靠消息根元素的 `data-mid` 属性测量，滚动时实时刷新。
 */

interface Mark {
  id: string;
  top: number;
}

export default function MessageScrubber({
  messages,
  tagsById,
  tagOptions,
  containerRef,
}: {
  messages: ChatMessage[];
  /** 消息标签：键 = DSH MessageId（已定稿），值 = 已选 tag id 数组。 */
  tagsById: Record<string, string[]>;
  tagOptions: readonly ChatTag[];
  /** 滚动容器（chat.history）引用，用于测量与定位。 */
  containerRef: RefObject<HTMLDivElement | null>;
}) {
  const [marks, setMarks] = useState<Mark[]>([]);
  const [hover, setHover] = useState<number | null>(null);

  /** 量取每条消息根元素相对容器视口顶部的纵向位置（滚动时实时变化）。 */
  const measure = useCallback(() => {
    const c = containerRef.current;
    if (!c) return;
    const cRect = c.getBoundingClientRect();
    const out: Mark[] = [];
    for (const el of c.querySelectorAll<HTMLElement>("[data-mid]")) {
      const id = el.getAttribute("data-mid");
      if (id) out.push({ id, top: el.getBoundingClientRect().top - cRect.top });
    }
    setMarks(out);
  }, [containerRef]);

  // 消息变化（含流式/乐观增补）与滚动/窗口尺寸变化时重测。
  useLayoutEffect(() => {
    measure();
    const c = containerRef.current;
    if (!c) return;
    const onScroll = () => measure();
    const onResize = () => measure();
    c.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      c.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [measure, messages]);

  /** 点击横线 → 平滑滚动到对应消息（留出 8px 呼吸边距）。 */
  const jump = (id: string) => {
    const c = containerRef.current;
    if (!c) return;
    log.info("点击滚动指示条定位到消息", { op: "jump", where: "components/chat/MessageScrubber.tsx#jump", fields: { id } });
    const el = c.querySelector<HTMLElement>(`[data-mid="${id}"]`);
    if (!el) return;
    const target = el.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop - 8;
    c.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  };

  /** 横线颜色：该消息有标签 → 第一个标签的颜色；否则灰（CSS 默认）。 */
  const colorOf = (m: ChatMessage): string | undefined => {
    if (!m.messageId) return undefined;
    const tids = tagsById[m.messageId];
    if (!tids || tids.length === 0) return undefined;
    const first = tagOptions.find((o) => o.id === tids[0]);
    return `var(${tagColorVar(first?.color ?? "gray-2")})`;
  };

  // 横线可见条宽度：hover 时当前条 ×2、上下两条 ×1.5；否则基准 9px。
  const BASE = 9;
  const widthOf = (i: number): number => {
    if (hover === null) return BASE;
    if (hover === i) return BASE * 2;
    if (Math.abs(hover - i) === 1) return BASE * 1.5;
    return BASE;
  };

  // 仅一条消息时不显示横条
  if (marks.length <= 1) return null;

  return (
    <div className={chat.scrub}>
      {marks.map((mk, i) => {
        const m = messages.find((x) => x.id === mk.id);
        if (!m) return null;
        const color = colorOf(m);
        const tip = m.text.length > 200 ? `${m.text.slice(0, 200)}…` : m.text;
        return (
          <button
            key={mk.id}
            type="button"
            className={chat.scrubMark}
            title={tip}
            aria-label={m.role === "user" ? `定位到提问：${tip.slice(0, 50)}` : `定位到回答：${tip.slice(0, 50)}`}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
            onClick={() => jump(mk.id)}
          >
            <span
              className={chat.scrubBar}
              style={{ ...(color ? { background: color } : {}), width: widthOf(i) }}
            />
          </button>
        );
      })}
    </div>
  );
}

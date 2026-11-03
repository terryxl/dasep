/**
 * ComposerAttachments —— 聊天输入框上方的「待发送附件」横条（纯展示 + 溢出横向滚动）。
 *
 * 不持有业务状态：items 来自 useChatAttachments，移除回调由聊天页透传。
 * 版式：**单行横条**（横向排列、不换行）；内容超出宽度时，两端浮现浮动箭头用于横向滚动。
 * 另通过 onHeight 上报横条实测高度：横条悬浮、不占输入框高度，故聊天页需据此把
 * 「回到底部」按钮同步上移（见 chat.module.scss .downBtn / --attach-rail-h）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { StagedAttachment } from "../../hooks/useChatAttachments";
import { fileFrontIcon } from "./markdown/fileIcons";
import chat from "../../styles/chat.module.scss";
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.composer-attachments")

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 滚动箭头图标（内联 SVG，免额外依赖）。 */
function Chevron({ dir }: { dir: "left" | "right" }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden>
      <path
        d={dir === "left" ? "M15 5 8 12l7 7" : "M9 5l7 7-7 7"}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ComposerAttachments({
  items,
  onRemove,
  onHeight,
}: {
  items: readonly StagedAttachment[];
  onRemove: (id: string) => void;
  /** 横条高度回调（无附件时为 0）：聊天页据此把「回到底部」按钮同步上移。 */
  onHeight?: (h: number) => void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  // 回调放 ref：聊天页传的是稳定 setState，但用 ref 读可让下方的 effect 依赖保持精简。
  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;
  // 两端是否还有可滚动内容（决定浮动箭头显隐）；1px 容差吸收亚像素误差。
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const syncArrows = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setCanLeft(el.scrollLeft > 1);
    setCanRight(max > 1 && el.scrollLeft < max - 1);
  }, []);

  /** 上报横条实测高度（border-box）。 */
  const report = useCallback(() => {
    onHeightRef.current?.(railRef.current?.offsetHeight ?? 0);
  }, []);

  // 横条挂载/卸载：挂 ResizeObserver（尺寸变化 → 重判箭头 + 上报高度），挂载后立即判一次。
  const attachRail = useCallback(
    (el: HTMLDivElement | null) => {
      roRef.current?.disconnect();
      roRef.current = null;
      railRef.current = el;
      if (!el) {
        setCanLeft(false);
        setCanRight(false);
        return;
      }
      const ro = new ResizeObserver(() => {
        syncArrows();
        report();
      });
      ro.observe(el);
      roRef.current = ro;
      syncArrows();
      report();
    },
    [syncArrows, report],
  );

  // 附件增删 → 内容/高度变化 → 重判箭头并上报高度。
  useEffect(() => {
    syncArrows();
    report();
  }, [items, syncArrows, report]);

  // 空列表（横条已卸载）→ 高度归零，聊天页把「回到底部」放回原位。
  useEffect(() => {
    if (items.length === 0) onHeightRef.current?.(0);
  }, [items.length]);

  useEffect(() => {
    const onResize = () => {
      syncArrows();
      report();
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      roRef.current?.disconnect();
      roRef.current = null;
    };
  }, [syncArrows, report]);

  if (items.length === 0) return null;

  return (
    <div className={chat.attachRail} ref={attachRail}>
      <div className={chat.attachStrip} ref={stripRef} onScroll={syncArrows}>
        {items.map((it) => (
          <div
            key={it.id}
            className={chat.attachCard}
            data-error={it.status === "error" || undefined}
            // 「工作区文件引用」条目（`@` 选中的文件）：与常规附件同一张 chip，只是不上传
            data-path={it.hostPath !== undefined || undefined}
          >
            {it.previewUrl ? (
              <img className={chat.attachThumb} src={it.previewUrl} alt={it.name} loading="lazy" decoding="async" />
            ) : (
              <span className={chat.attachIc}>{fileFrontIcon(it.name)}</span>
            )}
            <span className={chat.attachInfo}>
              {/* 卡片上只显示文件名；引用的工作区文件把**完整路径**挂在 title 上 */}
              <span className={chat.attachName} title={it.hostPath ?? it.name}>
                {it.name}
              </span>
              <span className={chat.attachSize}>{it.status === "error" ? (it.error ?? "上传失败") : fmtSize(it.size)}</span>
            </span>
            <button
              type="button"
              className={chat.attachRm}
              aria-label="移除附件"
              title="移除附件"
              onClick={() => onRemove(it.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      {canLeft && (
        <button
          type="button"
          className={`${chat.railArrow} ${chat.railArrowLeft}`}
          aria-label="向前查看附件"
          title="向前查看附件"
          onClick={() => stripRef.current?.scrollBy({ left: -240, behavior: "smooth" })}
        >
          <Chevron dir="left" />
        </button>
      )}
      {canRight && (
        <button
          type="button"
          className={`${chat.railArrow} ${chat.railArrowRight}`}
          aria-label="向后查看附件"
          title="向后查看附件"
          onClick={() => stripRef.current?.scrollBy({ left: 240, behavior: "smooth" })}
        >
          <Chevron dir="right" />
        </button>
      )}
    </div>
  );
}

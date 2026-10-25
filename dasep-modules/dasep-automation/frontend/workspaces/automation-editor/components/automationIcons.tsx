import type { ReactNode } from "react";

function Svg({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** 闹钟图标（空态大图标）。 */
export function AlarmClock() {
  return (
    <Svg>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2.5" />
      <path d="M5 2.5 2 5" />
      <path d="M19 2.5 22 5" />
    </Svg>
  );
}

/** 单独的可缩放闹钟（列表行左侧小图标）。 */
export function AlarmClock28({ size = 28 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      width={size}
      height={size}
    >
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2.5" />
      <path d="M5 2.5 2 5" />
      <path d="M19 2.5 22 5" />
    </svg>
  );
}

/** 暂停（两条竖杠）：悬浮动作「暂停」。 */
export function PauseIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      width={14}
      height={14}
    >
      <rect x="6" y="4" width="4" height="16" rx="1.2" />
      <rect x="14" y="4" width="4" height="16" rx="1.2" />
    </svg>
  );
}

/** 恢复（三角）：悬浮动作「恢复」。 */
export function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" width={14} height={14}>
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}

/** 停止（方块）：执行中点击停止。 */
export function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" width={14} height={14}>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  );
}
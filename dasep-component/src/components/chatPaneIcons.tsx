/**
 * 聊天页「右侧分屏预览」专题图标（2026-11-08 从 dasep-desktop/src/pages/Chat.tsx 收归本包）。
 *
 * 与 `icons.tsx` 的通用图标是**两套尺寸口径**，别混用：
 *  - 这里是 16 视口、svg 自带 width/height=14（IconSplit 15）的细线条图标，服务于
 *    分屏横条 / 标签页关闭 / 标题栏分屏开关这类紧凑按钮；
 *  - `icons.tsx` 是 24 视口、尺寸交给宿主 CSS 的通用图标。
 * 直接拿通用图标替换会让分屏按钮的线宽和留白明显变粗，所以原样搬过来、不改 path。
 *
 * 命名统一带 `ChatPane` 前缀：`index.ts` 已 `export * from './components/icons.tsx'`，
 * 那边已有 IconRefresh / IconFolder / IconClose / IconCopy / IconCheck 等同名导出，
 * 不前缀会在 barrel 里撞成 TS2308（重复导出）。
 *
 * 壳 `pages/Chat.tsx` 用别名导入（`ChatPaneIconRefresh as IconRefresh`），
 * 功能按钮的 JSX 因此一行都不用改，直接引用本包导出的图标。
 */
/** 刷新（分屏横条）。 */
export function ChatPaneIconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.4 2.2v3.1h-3.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 在系统打开 / 用默认应用打开（外链箭头 + 窗口）。 */
export function ChatPaneIconExternal() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.5 2.5h4v4M13.5 2.5 7 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 9.8v2.7a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 打开所在目录（文件夹）。 */
export function ChatPaneIconFolder() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M1.8 5.2h4l1.1 1.6h7.3v6a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 关闭分屏标签（✕）。 */
export function ChatPaneIconClose() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m4 4 8 8M12 4l-8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 分屏开关（左右两栏）。 */
export function ChatPaneIconSplit() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="1.9"
        y="2.9"
        width="12.2"
        height="10.2"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path d="M9.7 3.4v9.2" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** 分屏横条的「全屏 / 还原」：四角外扩 ↔ 内收。 */
export function ChatPaneIconFull({ exit = false }: { exit?: boolean }) {
  return exit ? (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M6.2 2.5v3.7H2.5M9.8 13.5V9.8h3.7M2.5 9.8h3.7v3.7M13.5 6.2H9.8V2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.8 2.5h3.7v3.7M6.2 13.5H2.5V9.8M13.5 9.8v3.7H9.8M2.5 6.2V2.5h3.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 复制内容（两层圆角矩形）。 */
export function ChatPaneIconCopy() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="5.4"
        y="5.4"
        width="8.2"
        height="8.2"
        rx="1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M10.6 3.2V3a1.6 1.6 0 0 0-1.6-1.6H4a1.6 1.6 0 0 0-1.6 1.6v5A1.6 1.6 0 0 0 4 9.6h.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 「已复制」确认态（对勾）。 */
export function ChatPaneIconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3.2 8.4 3.2 3.2 6.4-7.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

import type { ReactNode } from "react";

/**
 * 统一 SVG 封装：24 视口描边图标，尺寸由宿主 CSS 控制（如 .nav-item svg / .icon-btn svg）。
 *
 * 导出是为了让**专题图标文件**复用同一套观感 —— 目前只有 `systemIcons.tsx`（三方产品线图标）。
 */
export function Svg({ children, sw = 2 }: { children: ReactNode; sw?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export function IconHouse() {
  return (
    <Svg>
      <path d="M3 10.5L12 3l9 7.5" />
      <path d="M5 9.5V21h14V9.5" />
    </Svg>
  );
}

export function IconLayers() {
  return (
    <Svg>
      <path d="M12 2l9 5-9 5-9-5z" />
      <path d="M3 12l9 5 9-5" />
    </Svg>
  );
}

export function IconShield() {
  return (
    <Svg>
      <path d="M12 2l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6z" />
      <path d="M9 12l2 2 4-4" />
    </Svg>
  );
}

export function IconFileText() {
  return (
    <Svg>
      <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
      <rect x="8" y="2" width="8" height="4" rx="1" />
      <path d="M9 12h6M9 16h4" />
    </Svg>
  );
}

export function IconActivity() {
  return (
    <Svg>
      <path d="M3 12h4l3 8 4-16 3 8h4" />
    </Svg>
  );
}

export function IconMerge() {
  return (
    <Svg>
      <circle cx="6" cy="6" r="2" />
      <circle cx="18" cy="18" r="2" />
      <path d="M6 8v4a4 4 0 0 0 4 4h6" />
    </Svg>
  );
}

export function IconFileCheck() {
  return (
    <Svg>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8M8 17h5" />
    </Svg>
  );
}

export function IconCheck() {
  return (
    <Svg>
      <path d="M20 6L9 17l-5-5" />
    </Svg>
  );
}

export function IconSliders() {
  return (
    <Svg>
      <path d="M4 6h8M4 12h2M4 18h8" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="10" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
    </Svg>
  );
}

export function IconKey() {
  return (
    <Svg>
      <circle cx="8" cy="15" r="4" />
      <path d="M10.85 12.15L19 4" />
      <path d="M17 6l2 2" />
      <path d="M14 9l2 2" />
    </Svg>
  );
}

export function IconArrow() {
  return (
    <Svg>
      <path d="M4 17l6-6-6-6" />
      <path d="M12 19h8" />
    </Svg>
  );
}

export function IconBook() {
  return (
    <Svg>
      <path d="M12 6.25c-3.5-2.5-6.5-1.7-8 0-1.6 1.7-2 4.6-.3 7 1.3 1.8 4 3.4 8.3 5.75 4.3-2.35 7-3.95 8.3-5.75 1.7-2.4 1.3-5.3-.3-7-1.5-1.7-4.5-2.5-8 0z" />
    </Svg>
  );
}

export function IconFolder() {
  return (
    <Svg>
      <path d="M3 7a2 2 0 0 1 2-2h3.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Svg>
  );
}

/**
 * 圆角窄版文件夹（近方比例、大圆角、细描边）——侧栏工作空间分组头专用。
 *
 * 与 IconFolder（宽版、小圆角、肚子里的 tab 拉满左侧）刻意区分：这里 tab 很短、
 * 主体接近正方，描边更细，单独摆在文字左侧时不抢视觉（见 `.ws-head .ws-ic svg`）。
 */
export function IconFolderRound() {
  return (
    <Svg sw={1.7}>
      <path d="M3 17.88V6.24a2.4 2.4 0 0 1 2.4-2.4h3.36a1.68 1.68 0 0 1 1.32.54l.9.9a1.68 1.68 0 0 0 1.32.48H18.6a2.4 2.4 0 0 1 2.4 2.4v9.72a2.4 2.4 0 0 1-2.4 2.4H5.4a2.4 2.4 0 0 1-2.4-2.4z" />
    </Svg>
  );
}

/** 机器人（数字员工）——天线 + 圆角方形头部 + 两只竖点眼睛。 */
export function IconRobot() {
  return (
    <Svg sw={1.8}>
      <circle cx="12" cy="4.4" r="1.7" />
      <path d="M12 6.1V10" />
      <rect x="3" y="10" width="18" height="11" rx="3.5" />
      <path d="M8.7 14.6v1.9M15.3 14.6v1.9" />
    </Svg>
  );
}

/**
 * 方形笔（新建/编辑）——圆角方框 + 斜插的笔，笔身压住方框右上角（框在右上角断开）。
 * 侧栏「新建任务」用它：比纯铅笔（IconPencil）更强调「新建一条记录」。
 */
export function IconSquarePen() {
  return (
    <Svg>
      <path d="M12.5 3.5H5.5A2.5 2.5 0 0 0 3 6v12.5A2.5 2.5 0 0 0 5.5 21H18a2.5 2.5 0 0 0 2.5-2.5V12" />
      <path d="M18.4 2.6a2 2 0 0 1 2.8 2.8l-8.6 8.6-3.6 1 1-3.6z" />
    </Svg>
  );
}

/** 店面（市场）——遮阳棚 + 店体 + 门，比 tag 更贴「市场」语义。 */
export function IconStorefront() {
  return (
    <Svg sw={1.8}>
      <path d="M4 9.5 5.6 4.2A1.5 1.5 0 0 1 7 3.2h10a1.5 1.5 0 0 1 1.4 1L20 9.5" />
      <path d="M3 9.5h18" />
      <path d="M5 9.5V19a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9.5" />
      <path d="M9.8 21v-4.8h4.4V21" />
    </Svg>
  );
}

/** 关闭（✕）——弹层右上角。 */
export function IconX() {
  return (
    <Svg>
      <path d="M6 6l12 12M18 6L6 18" />
    </Svg>
  );
}

/** 文件夹 + 加号——「添加本地文件夹」。 */
export function IconFolderPlus() {
  return (
    <Svg>
      <path d="M3 7a2 2 0 0 1 2-2h3.5l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M12 11v6M9 14h6" />
    </Svg>
  );
}

export function IconWindow() {
  return (
    <Svg>
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <path d="M3 10h18" />
    </Svg>
  );
}

export function IconWindowSquare() {
  return (
    <Svg>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M9 21V9" />
    </Svg>
  );
}

export function IconMail() {
  return (
    <Svg>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="M22 7l-10 6L2 7" />
    </Svg>
  );
}

export function IconTrash() {
  return (
    <Svg>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </Svg>
  );
}

/** 归档：收纳盒 + 向下箭头（收入）。 */
export function IconArchive() {
  return (
    <Svg>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d="M12 11v5" />
      <path d="M9.5 13.5 12 16l2.5-2.5" />
    </Svg>
  );
}

/** 撤销归档：向上箭头从托盘取出（恢复到列表）。 */
export function IconUnarchive() {
  return (
    <Svg>
      <path d="M12 15V4" />
      <path d="M8.5 7.5 12 4l3.5 3.5" />
      <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </Svg>
  );
}

export function IconDb() {
  return (
    <Svg>
      <rect x="2" y="7" width="20" height="14" rx="2" />
      <path d="M2 7V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v2" />
    </Svg>
  );
}

export function IconDownload() {
  return (
    <Svg>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="M7 10l5 5 5-5" />
      <path d="M12 15V3" />
    </Svg>
  );
}

export function IconChart() {
  return (
    <Svg>
      <path d="M3 3v18h18" />
      <path d="M19 9l-5 5-4-4-4 4" />
    </Svg>
  );
}

export function IconSwap() {
  return (
    <Svg>
      <path d="M20 7h-9" />
      <path d="M14 17H5" />
      <path d="M17 3v4l4 4-4 4" />
      <path d="M7 21v-4l-4-4 4-4" />
    </Svg>
  );
}

export function IconMenu() {
  return (
    <Svg>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </Svg>
  );
}

export function IconBell() {
  return (
    <Svg>
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </Svg>
  );
}

export function IconWifi() {
  return (
    <Svg>
      <path d="M5 12.55a11 11 0 0 1 14.08 0" />
      <path d="M1.42 9a16 16 0 0 1 21.16 0" />
      <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
      <circle cx="12" cy="20" r="1" />
    </Svg>
  );
}

export function IconGear() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.02a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.02a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.02a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Svg>
  );
}

export function IconSend() {
  return (
    <Svg>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4z" />
    </Svg>
  );
}

/** 停止（实心圆角方块）——生成中替换发送图标，点击中断当前输出。 */
export function IconStop() {
  return (
    <Svg sw={0}>
      <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
    </Svg>
  );
}

/** 搜索（放大镜）——市场搜索框。 */
export function IconSearch() {
  return (
    <Svg>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </Svg>
  );
}

/** 提示灯（灯泡）——市场底部的说明条。 */
export function IconBulb() {
  return (
    <Svg>
      <path d="M12 2a7 7 0 0 1 7 7c0 2.4-1.2 3.8-2.2 5-.7.9-1.8 1.4-1.8 2.5h-6c0-1.1-1.1-1.6-1.8-2.5C6.2 12.8 5 11.4 5 9a7 7 0 0 1 7-7z" />
      <path d="M9 22a3 3 0 0 0 6 0" />
    </Svg>
  );
}

/** 摘要（文档 + 文本行） */
export function IconSummary() {
  return (
    <Svg>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M9 13h6M9 17h6" />
      <path d="M9 9h3" />
    </Svg>
  );
}

/** 标签（tag） */
export function IconTag() {
  return (
    <Svg>
      <path d="M3 3h7l11 11-7 7L3 10z" />
      <circle cx="7.5" cy="7.5" r="1.3" />
    </Svg>
  );
}

/** 模型上下文（对话气泡 + 内容线）：表达当前对话作为模型的记忆/上下文 */
export function IconContext() {
  return (
    <Svg>
      <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.7-.3-3.9-.9L3 20l1.4-4.2A8.5 8.5 0 1 1 21 11.5z" />
      <path d="M9 10.5h6M9 13.5h4" />
    </Svg>
  );
}

export function IconPlus() {
  return (
    <Svg sw={1.5}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

/** 附件（回形针）——输入框右侧「上传文件」圆钮。 */
export function IconPaperclip() {
  return (
    <Svg sw={1.6}>
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </Svg>
  );
}

export function IconPencil() {
  return (
    <Svg>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
    </Svg>
  );
}

export function IconBolt() {
  return (
    <Svg>
      <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
    </Svg>
  );
}

export function IconLink() {
  return (
    <Svg>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </Svg>
  );
}

export function IconLinkOff() {
  return (
    <Svg>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
      <path d="M4 4l16 16" />
    </Svg>
  );
}

export function IconChat() {
  return (
    <Svg>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </Svg>
  );
}

export function IconSparkles() {
  return (
    <Svg>
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
      <path d="M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1" />
    </Svg>
  );
}

export function IconUser() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="3" />
      <path d="M20 21a8 8 0 1 0-16 0" />
    </Svg>
  );
}

/** 工作空间折叠箭头（2.5 描边，CSS 通过 .caret 控制尺寸）。 */
export function IconCaret() {
  return (
    <svg
      className="caret"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/** 图钉（置顶/取消置顶） */
export function IconPin() {
  return (
    <Svg>
      <path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z" />
      <path d="M12 15v5" />
    </Svg>
  );
}

/** 三点更多（水平省略号，描边保证任意字体下等宽居中） */
export function IconDots() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </svg>
  );
}

/** 复制（两层方框） */
export function IconCopy() {
  return (
    <Svg>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  );
}

/** 重新生成（环形箭头） */
export function IconRefresh() {
  return (
    <Svg>
      <path d="M21 12a9 9 0 1 1-3-6.7" />
      <path d="M21 4v5h-5" />
    </Svg>
  );
}

/** 分享（空心弯曲箭头） */
export function IconShare() {
  return (
    <Svg>
      <path d="M5 18c0-6.5 4-9 11.5-9" />
      <path d="M13.5 6l3 3-3 3" />
    </Svg>
  );
}

/** 点赞（大拇指向上） */
export function IconThumbUp() {
  return (
    <Svg>
      <path d="M7 10v12" />
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    </Svg>
  );
}

/** 点踩（大拇指向下） */
export function IconThumbDown() {
  return (
    <Svg>
      <path d="M17 14V2" />
      <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />
    </Svg>
  );
}

/** 收藏（书签） */
export function IconBookmark() {
  return (
    <Svg>
      <path d="M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
    </Svg>
  );
}

/** 引用回复（消息 + 回复箭头） */
export function IconReply() {
  return (
    <Svg>
      <path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" />
      <path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" />
    </Svg>
  );
}

/** 翻译（多语言 A/文） */
export function IconTranslate() {
  return (
    <Svg>
      <path d="M5 8l6 6" />
      <path d="M4 14l6-6 2-3" />
      <path d="M2 5h12" />
      <path d="M7 2h1" />
      <path d="M22 22l-5-10-5 10" />
      <path d="M14 18h6" />
    </Svg>
  );
}

/** 信息（圆圈 i）——设置「关于」 */
export function IconInfo() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </Svg>
  );
}

/** 警告（圆圈叹号）——重点 / 提醒类标签 */
export function IconAlert() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 7.5v5" />
      <path d="M12 16.5h.01" />
    </Svg>
  );
}

/** 关闭（叉） */
export function IconClose() {
  return (
    <Svg>
      <path d="M18 6L6 18M6 6l12 12" />
    </Svg>
  );
}

/** 锁（企业统一 / 不可修改） */
export function IconLock() {
  return (
    <Svg sw={1.8}>
      <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
    </Svg>
  );
}

/** 保存（软盘） */
export function IconSave() {
  return (
    <Svg sw={1.8}>
      <path d="M5 4h11.5L20 7.5V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19V5.5A1.5 1.5 0 0 1 5.5 4z" />
      <path d="M8 4v5h7V4" />
      <path d="M7 14h10v6H7z" />
    </Svg>
  );
}

/** 眼睛（显示原文） */
export function IconEye() {
  return (
    <Svg>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}

/** 眼睛划线（隐藏） */
export function IconEyeOff() {
  return (
    <Svg>
      <path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.5 13.5 0 0 0 2 11s3.5 7 10 7a9.3 9.3 0 0 0 5.39-1.61" />
      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
      <path d="M2 2l20 20" />
    </Svg>
  );
}

/** 上传（托盘 + 上箭头）——「上传文件或图片」。与 IconDownload 对称。 */
export function IconUpload() {
  return (
    <Svg>
      <path d="M21 15v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3" />
      <path d="M7 9l5-5 5 5" />
      <path d="M12 4v12" />
    </Svg>
  );
}

/** 数据驱动的图标映射（home.ts 中的 icon 键 → ReactNode）。 */
export const ICONS: Record<string, ReactNode> = {
  house: <IconHouse />,
  layers: <IconLayers />,
  shield: <IconShield />,
  filetext: <IconFileText />,
  activity: <IconActivity />,
  merge: <IconMerge />,
  filecheck: <IconFileCheck />,
  sliders: <IconSliders />,
  key: <IconKey />,
  arrow: <IconArrow />,
  book: <IconBook />,
  folder: <IconFolder />,
  folderround: <IconFolderRound />,
  folderplus: <IconFolderPlus />,
  robot: <IconRobot />,
  squarepen: <IconSquarePen />,
  storefront: <IconStorefront />,
  x: <IconX />,
  check: <IconCheck />,
  window: <IconWindow />,
  windowsquare: <IconWindowSquare />,
  mail: <IconMail />,
  trash: <IconTrash />,
  db: <IconDb />,
  download: <IconDownload />,
  chart: <IconChart />,
  swap: <IconSwap />,
  bell: <IconBell />,
  wifi: <IconWifi />,
  gear: <IconGear />,
  send: <IconSend />,
  stop: <IconStop />,
  plus: <IconPlus />,
  paperclip: <IconPaperclip />,
  pencil: <IconPencil />,
  bolt: <IconBolt />,
  link: <IconLink />,
  linkoff: <IconLinkOff />,
  upload: <IconUpload />,
  chat: <IconChat />,
  sparkles: <IconSparkles />,
  user: <IconUser />,
  copy: <IconCopy />,
  refresh: <IconRefresh />,
  share: <IconShare />,
  like: <IconThumbUp />,
  dislike: <IconThumbDown />,
  bookmark: <IconBookmark />,
  reply: <IconReply />,
  translate: <IconTranslate />,
  summary: <IconSummary />,
  tag: <IconTag />,
  context: <IconContext />,
  close: <IconClose />,
  info: <IconInfo />,
  alert: <IconAlert />,
  down: <IconCaret />,
  eye: <IconEye />,
  eyeoff: <IconEyeOff />,
  lock: <IconLock />,
  save: <IconSave />,
  search: <IconSearch />,
  bulb: <IconBulb />,
};
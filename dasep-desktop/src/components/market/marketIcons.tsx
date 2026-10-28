import type { ReactNode } from "react";

/** 市场卡片图标 —— 24 视口描边图标，尺寸由 .ic svg 控制。 */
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

export const MARKET_ICONS: Record<string, ReactNode> = {
  sparkle: (
    <Svg>
      <path d="M12 5l1.7 4.3L18 11l-4.3 1.7L12 17l-1.7-4.3L6 11l4.3-1.7z" />
    </Svg>
  ),
  tag: (
    <Svg>
      <path d="M3 10V5a2 2 0 0 1 2-2h5l6-2-2 6 2 2-2 3 4 4-7 7z" />
    </Svg>
  ),
  doclines: (
    <Svg>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M8 9h8M8 13h5M8 17h8" />
    </Svg>
  ),
  doc: (
    <Svg>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M9 6a3 3 0 0 0 6 0h3v4h-3a3 3 0 0 0-6 0z" />
    </Svg>
  ),
  board: (
    <Svg>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M3 20h18M8 8v4M12 8v4M16 8v4" />
    </Svg>
  ),
  grid: (
    <Svg>
      <rect x="3" y="3" width="8" height="8" rx="1.5" />
      <rect x="13" y="3" width="8" height="8" rx="1.5" />
      <rect x="3" y="13" width="8" height="8" rx="1.5" />
      <rect x="13" y="13" width="8" height="8" rx="1.5" />
    </Svg>
  ),
  sparkleplus: (
    <Svg>
      <path d="M12 3l1.7 4.3 4.3 1.7-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7z" />
      <path d="M4 18l1 2.5L7.5 22 6 19.5c-.8-1-1.4-1-2 0z" />
    </Svg>
  ),
  docdown: (
    <Svg>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M12 18v-5M9 15l3 3 3-3" />
    </Svg>
  ),
  list: (
    <Svg>
      <path d="M3 6h18M3 12h18M3 18h12" />
      <path d="M18 14v6M14 18h8" />
    </Svg>
  ),
  mail: (
    <Svg>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-10 6L2 7" />
    </Svg>
  ),
  swap: (
    <Svg>
      <path d="M9 12 6 8l12 0-3 4 3 4-12 0z" />
    </Svg>
  ),
  chart: (
    <Svg>
      <path d="M3 3v18h18" />
      <path d="M7 14l3-4 3 2 4-5" />
    </Svg>
  ),
  code: (
    <Svg>
      <path d="M16 18l6-6-4-4-6 6v4h4z" />
      <path d="M8 17l-4 4" />
      <rect x="7" y="8" width="10" height="5" rx="1" />
    </Svg>
  ),
  bag: (
    <Svg>
      <path d="M5 9h14l-1 12H6L5 9z" />
      <path d="M9 9V6a3 3 0 0 1 6 0v3" />
    </Svg>
  ),
  globe: (
    <Svg>
      <path d="M2 12h20M4 12a9 9 0 0 1 16 0M4 12a9 9 0 0 0 16 0" />
      <rect x="9" y="14" width="6" height="7" rx="1" />
    </Svg>
  ),
  clock: (
    <Svg>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </Svg>
  ),
  chat: (
    <Svg>
      <path d="M21 15a4 4 0 0 1-4 4H8l-5 3v-7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />
    </Svg>
  ),
  layers: (
    <Svg>
      <path d="M12 3 3 8l9 5 9-5z" />
      <path d="M3 12l9 5 9-5" />
      <path d="M3 16l9 5 9-5" />
    </Svg>
  ),
  user: (
    <Svg>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" />
    </Svg>
  ),
  /* ---- 数字员工分色头像 glyph（白描边，配合 EMPLOYEE_AVATARS 的渐变底） ---- */
  pen: (
    <Svg>
      <path d="M16.5 3.5l4 4L8 20H4v-4z" />
      <path d="M13.5 6.5l4 4" />
    </Svg>
  ),
  headset: (
    <Svg>
      <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
      <rect x="3" y="14" width="4.5" height="6" rx="1.5" />
      <rect x="16.5" y="14" width="4.5" height="6" rx="1.5" />
      <path d="M20 20a3 3 0 0 1-3 2h-3" />
    </Svg>
  ),
  bars: (
    <Svg>
      <path d="M3 21h18" />
      <path d="M6 21v-7M12 21V5M18 21v-10" />
    </Svg>
  ),
  megaphone: (
    <Svg>
      <path d="M18 5 7 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l11 4z" />
      <path d="M9 15.5 10.5 21" />
      <path d="M21 9.5a4 4 0 0 1 0 5" />
    </Svg>
  ),
  gear: (
    <Svg>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Svg>
  ),
  briefcase: (
    <Svg>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 13h18" />
    </Svg>
  ),
  puzzle: (
    <Svg>
      <path d="M9 3h6v2a2 2 0 0 0 4 0h1v5h-1a2 2 0 0 0 0 4h1v5h-1a2 2 0 0 0-4 0h-6v-2a2 2 0 0 0-4 0H3v-5h1a2 2 0 0 0 0-4H3V3h1a2 2 0 0 0 4 0z" />
    </Svg>
  ),
};

/** 数字员工分色头像（参考飞书机器人图标：圆角方块 + 鲜艳渐变底 + 白职责图标）。
 *  键 = 内置模板名；未命中的（云来源 / 未来新模板）走默认头像（品牌蓝 + 人形，即第一张卡的样式）。 */
export const EMPLOYEE_AVATARS: Record<string, { bg: string; icon: ReactNode }> = {
  人事助理: { bg: "linear-gradient(135deg, #5b8cff, #3b5bdb)", icon: MARKET_ICONS["user"] },
  内容运营: { bg: "linear-gradient(135deg, #ff8a5c, #f0435c)", icon: MARKET_ICONS["pen"] },
  客服专员: { bg: "linear-gradient(135deg, #2dd4bf, #0e9db8)", icon: MARKET_ICONS["headset"] },
  数据分析师: { bg: "linear-gradient(135deg, #b18cff, #7c5cff)", icon: MARKET_ICONS["bars"] },
  网络推广: { bg: "linear-gradient(135deg, #f472b6, #d6338f)", icon: MARKET_ICONS["megaphone"] },
  软件架构: { bg: "linear-gradient(135deg, #6d7bff, #4f46e5)", icon: MARKET_ICONS["layers"] },
  软件集成运维: { bg: "linear-gradient(135deg, #4ade80, #0e9f6e)", icon: MARKET_ICONS["gear"] },
  售前顾问: { bg: "linear-gradient(135deg, #fbbf24, #ef8a0c)", icon: MARKET_ICONS["briefcase"] },
  项目经理: { bg: "linear-gradient(135deg, #38bdf8, #2563eb)", icon: MARKET_ICONS["board"] },
};

/** 取数字员工头像：命中模板名给分色渐变；否则默认（undefined = 沿用 .ic 原有品牌渐变）。 */
export function employeeAvatar(name: string): { bg?: string; icon: ReactNode } {
  const hit = EMPLOYEE_AVATARS[name];
  if (hit) return hit;
  return { icon: MARKET_ICONS["user"] };
}

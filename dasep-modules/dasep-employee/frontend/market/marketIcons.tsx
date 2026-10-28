import type { ReactNode } from "react";

/** 数字员工市场图标 —— 24 视口描边图标（从壳 dasep-desktop 迁入，供市场卡片/详情使用）。 */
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

export const EMPLOYEE_MARKET_ICONS: Record<string, ReactNode> = {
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
  board: (
    <Svg>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M9 21V9" />
    </Svg>
  ),
};

/** 数字员工分色头像（飞书机器人风格：圆角方块 + 鲜艳渐变底 + 白职责图标）。
 *  键 = 内置模板名；未命中的（云来源 / 未来新模板）走默认头像（品牌蓝 + 人形）。 */
export const EMPLOYEE_AVATARS: Record<string, { bg: string; icon: ReactNode }> = {
  人事助理: { bg: "linear-gradient(135deg, #5b8cff, #3b5bdb)", icon: EMPLOYEE_MARKET_ICONS["user"] },
  内容运营: { bg: "linear-gradient(135deg, #ff8a5c, #f0435c)", icon: EMPLOYEE_MARKET_ICONS["pen"] },
  客服专员: { bg: "linear-gradient(135deg, #2dd4bf, #0e9db8)", icon: EMPLOYEE_MARKET_ICONS["headset"] },
  数据分析师: { bg: "linear-gradient(135deg, #b18cff, #7c5cff)", icon: EMPLOYEE_MARKET_ICONS["bars"] },
  网络推广: { bg: "linear-gradient(135deg, #f472b6, #d6338f)", icon: EMPLOYEE_MARKET_ICONS["megaphone"] },
  软件架构: { bg: "linear-gradient(135deg, #6d7bff, #4f46e5)", icon: EMPLOYEE_MARKET_ICONS["layers"] },
  软件集成运维: { bg: "linear-gradient(135deg, #4ade80, #0e9f6e)", icon: EMPLOYEE_MARKET_ICONS["gear"] },
  售前顾问: { bg: "linear-gradient(135deg, #fbbf24, #ef8a0c)", icon: EMPLOYEE_MARKET_ICONS["briefcase"] },
  项目经理: { bg: "linear-gradient(135deg, #38bdf8, #2563eb)", icon: EMPLOYEE_MARKET_ICONS["board"] },
};

/** 取数字员工头像：命中模板名给分色渐变；否则默认（undefined = 沿用 .ic 原有品牌渐变）。 */
export function employeeAvatar(name: string): { bg?: string; icon: ReactNode } {
  const hit = EMPLOYEE_AVATARS[name];
  if (hit) return hit;
  return { icon: EMPLOYEE_MARKET_ICONS["user"] };
}

import type { ReactNode } from "react";

/** 数字员工市场卡片/详情的分色头像（参考飞书机器人图标：圆角方块 + 鲜艳渐变底 + 白职责图标）。
 *  本文件只包含「员工相关」的图标与配色，避免污染壳里被 prompt/skill/conn 共用的 marketIcons.tsx。
 *  所有 glyph 自给自足，不依赖任何外部图标表。 */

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

const user = (
  <Svg>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" />
  </Svg>
);
const pen = (
  <Svg>
    <path d="M16.5 3.5l4 4L8 20H4v-4z" />
    <path d="M13.5 6.5l4 4" />
  </Svg>
);
const headset = (
  <Svg>
    <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
    <rect x="3" y="14" width="4.5" height="6" rx="1.5" />
    <rect x="16.5" y="14" width="4.5" height="6" rx="1.5" />
    <path d="M20 20a3 3 0 0 1-3 2h-3" />
  </Svg>
);
const bars = (
  <Svg>
    <path d="M3 21h18" />
    <path d="M6 21v-7M12 21V5M18 21v-10" />
  </Svg>
);
const megaphone = (
  <Svg>
    <path d="M18 5 7 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l11 4z" />
    <path d="M9 15.5 10.5 21" />
    <path d="M21 9.5a4 4 0 0 1 0 5" />
  </Svg>
);
const layers = (
  <Svg>
    <path d="M12 3 3 8l9 5 9-5z" />
    <path d="M3 12l9 5 9-5" />
    <path d="M3 16l9 5 9-5" />
  </Svg>
);
const gear = (
  <Svg>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
  </Svg>
);
const briefcase = (
  <Svg>
    <rect x="3" y="7" width="18" height="13" rx="2" />
    <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <path d="M3 13h18" />
  </Svg>
);
const board = (
  <Svg>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M3 20h18M8 8v4M12 8v4M16 8v4" />
  </Svg>
);

/** 键 = 内置模板名；未命中的（云来源 / 未来新模板）走默认头像（品牌蓝 + 人形，即第一张卡的样式）。 */
export const EMPLOYEE_AVATARS: Record<string, { bg: string; icon: ReactNode }> = {
  人事助理: { bg: "linear-gradient(135deg, #5b8cff, #3b5bdb)", icon: user },
  内容运营: { bg: "linear-gradient(135deg, #ff8a5c, #f0435c)", icon: pen },
  客服专员: { bg: "linear-gradient(135deg, #2dd4bf, #0e9db8)", icon: headset },
  数据分析师: { bg: "linear-gradient(135deg, #b18cff, #7c5cff)", icon: bars },
  网络推广: { bg: "linear-gradient(135deg, #f472b6, #d6338f)", icon: megaphone },
  软件架构: { bg: "linear-gradient(135deg, #6d7bff, #4f46e5)", icon: layers },
  软件集成运维: { bg: "linear-gradient(135deg, #4ade80, #0e9f6e)", icon: gear },
  售前顾问: { bg: "linear-gradient(135deg, #fbbf24, #ef8a0c)", icon: briefcase },
  项目经理: { bg: "linear-gradient(135deg, #38bdf8, #2563eb)", icon: board },
};

/** 取数字员工头像：命中模板名给分色渐变；否则默认（undefined = 沿用 .ic 原有品牌渐变）。 */
export function employeeAvatar(name: string): { bg?: string; icon: ReactNode } {
  const hit = EMPLOYEE_AVATARS[name];
  if (hit) return hit;
  return { icon: user };
}

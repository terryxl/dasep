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

// ── 头像目录补充图标（与上方同款线性白描风格，供「新建/编辑数字员工」头像选择用） ──
const chat = (
  <Svg>
    <path d="M21 12a8 8 0 0 1-8 8H4l2.2-3.2A8 8 0 1 1 21 12z" />
  </Svg>
);
const search = (
  <Svg>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M20 20l-4.2-4.2" />
  </Svg>
);
const shield = (
  <Svg>
    <path d="M12 3l7 3v5c0 5-3.2 8.4-7 10-3.8-1.6-7-5-7-10V6z" />
  </Svg>
);
const star = (
  <Svg>
    <path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.4l6.1-.8z" />
  </Svg>
);
const rocket = (
  <Svg>
    <path d="M12 15c-1.5-1-3-3.5-3-6a7 7 0 0 1 3-6 7 7 0 0 1 3 6c0 2.5-1.5 5-3 6z" />
    <path d="M9 12l-3 2 1.5 3M15 12l3 2-1.5 3M10.5 18.5L12 21l1.5-2.5" />
  </Svg>
);
const book = (
  <Svg>
    <path d="M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z" />
    <path d="M4 19a2 2 0 0 1 2-2h14" />
  </Svg>
);
const coin = (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5v9M9.5 9.8c0-1.2 1.1-2 2.5-2s2.5.8 2.5 2-1.1 1.8-2.5 2-2.5.8-2.5 2 1.1 2 2.5 2 2.5-.8 2.5-2" />
  </Svg>
);
const leaf = (
  <Svg>
    <path d="M5 19C5 9 12 4 20 4c0 8-5 15-15 15z" />
    <path d="M5 19c3-5 7-9 11-11" />
  </Svg>
);
const heart = (
  <Svg>
    <path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 3c0 5.4-7.5 10-7.5 10z" />
  </Svg>
);

// ── 人形（男/女上半身）与机器人 glyph（同款线性白描风格，供头像目录扩充用） ──
/** 男性上半身：圆头 + 顶部短发弧 + 肩线。 */
const userMale = (
  <Svg>
    <circle cx="12" cy="8.5" r="4" />
    <path d="M8.2 7c.3-2.4 1.9-4 3.8-4s3.5 1.6 3.8 4" />
    <path d="M4.5 21c0-3.8 3.4-5.7 7.5-5.7s7.5 1.9 7.5 5.7" />
  </Svg>
);
/** 女性上半身：圆头 + 包住头部并垂到肩的长发轮廓 + 肩线。 */
const userFemale = (
  <Svg>
    <circle cx="12" cy="8.5" r="3.4" />
    <path d="M8.8 11.8C6.8 10.8 5.8 8.6 6.4 6.6 7 4.2 9.3 2.8 12 2.8s5 1.4 5.6 3.8c.6 2-.4 4.2-2.4 5.2" />
    <path d="M8.8 11.8 8.4 16M15.2 11.8l.4 4.2" />
    <path d="M4.5 21c0-3.6 3.4-5.5 7.5-5.5s7.5 1.9 7.5 5.5" />
  </Svg>
);
/** 2 人：前排完整 + 后排露头肩（群聊行 / 群头像最小的一档）。 */
const group2 = (
  <Svg>
    <circle cx="9.2" cy="8.2" r="3.3" />
    <path d="M3 19.5c0-3.1 2.8-5 6.2-5s6.2 1.9 6.2 5" />
    <path d="M15.6 5.4a3.3 3.3 0 0 1 0 6" />
    <path d="M17.2 14.9c2.3.6 3.8 2.2 3.8 4.3" />
  </Svg>
);
/** 3 人：中间一个大头 + 左右各一个露出头肩（比 2 人多一张脸，一眼可区分）。 */
const group3 = (
  <Svg>
    <circle cx="6.4" cy="8.4" r="2.6" />
    <circle cx="17.6" cy="8.4" r="2.6" />
    <circle cx="12" cy="10.2" r="3" />
    <path d="M5.6 20c0-3 2.9-4.6 6.4-4.6s6.4 1.6 6.4 4.6" />
    <path d="M2 18.2c0-2.3 1.7-3.8 4.2-3.8" />
    <path d="M22 18.2c0-2.3-1.7-3.8-4.2-3.8" />
  </Svg>
);
/** 4 人：后排两个头 + 前排两副完整头肩（人数最多的一档）。 */
const group4 = (
  <Svg>
    <circle cx="8.6" cy="6.6" r="2.3" />
    <circle cx="15.4" cy="6.6" r="2.3" />
    <circle cx="6.8" cy="11" r="2.5" />
    <circle cx="17.2" cy="11" r="2.5" />
    <path d="M2.4 20.2c0-2.8 2-4.4 4.4-4.4s4.4 1.6 4.4 4.4" />
    <path d="M12.8 20.2c0-2.8 2-4.4 4.4-4.4s4.4 1.6 4.4 4.4" />
  </Svg>
);
const robot = (
  <Svg>
    <rect x="4.5" y="7.5" width="15" height="11" rx="3.5" />
    <path d="M12 7.5V4.8" />
    <circle cx="12" cy="3.6" r="1.2" />
    <circle cx="9.3" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="14.7" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
    <path d="M9.5 16h5" />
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

/** 稳定 32 位哈希（与后端 employee-avatar.ts 同算法）。 */
function seedOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}

/**
 * 取数字员工头像：命中模板名给分色渐变；否则**按名字哈希在头像目录里稳定取一项**。
 *
 * 2026-11-25 用户反馈「技能建的员工头像全一样」：技能建团队不带头像，落库 avatar 为 NULL，
 * 这里原先一律回默认蓝人形 → 一批员工全长一个样。改成哈希取目录项后，存量员工也立刻
 * 各不相同的配色；新建员工则由后端按批分配 avatar id（更可靠，同批必不重样）。
 * 命中老模板名（人事助理/内容运营…）仍然优先，保持市场卡片的原有观感。
 */
export function employeeAvatar(name: string): { bg?: string; icon: ReactNode } {
  const hit = EMPLOYEE_AVATARS[name];
  if (hit) return hit;
  const choice = AVATAR_CHOICES[seedOf(name) % AVATAR_CHOICES.length];
  return choice ?? { icon: user };
}

// ── 头像选择目录（新建/编辑数字员工的「头像」字段数据源） ──
// 参考现有头像风格：圆角方块 + 鲜艳渐变底 + 白色职责图标；id 稳定（落库 dasep_employee.avatar），
// 目录只在**追加**时保持兼容（改名/删除 = 老员工头像回退名字映射，不报错）。
// ⚠️ 本目录**只收单人 / 机器人 glyph**：多人（群）头像在下面的 GROUP_AVATAR_CHOICES，
//    两边不交叉 —— 员工选头像看不到群头像，建群选头像也看不到员工的。
export interface AvatarChoice {
  id: string;
  bg: string;
  icon: ReactNode;
}

export const AVATAR_CHOICES: AvatarChoice[] = [
  { id: "a01", bg: "linear-gradient(135deg, #5b8cff, #3b5bdb)", icon: user },
  { id: "a02", bg: "linear-gradient(135deg, #ff8a5c, #f0435c)", icon: pen },
  { id: "a03", bg: "linear-gradient(135deg, #2dd4bf, #0e9db8)", icon: headset },
  { id: "a04", bg: "linear-gradient(135deg, #b18cff, #7c5cff)", icon: bars },
  { id: "a05", bg: "linear-gradient(135deg, #f472b6, #d6338f)", icon: megaphone },
  { id: "a06", bg: "linear-gradient(135deg, #6d7bff, #4f46e5)", icon: layers },
  { id: "a07", bg: "linear-gradient(135deg, #4ade80, #0e9f6e)", icon: gear },
  { id: "a08", bg: "linear-gradient(135deg, #fbbf24, #ef8a0c)", icon: briefcase },
  { id: "a09", bg: "linear-gradient(135deg, #38bdf8, #2563eb)", icon: board },
  { id: "a10", bg: "linear-gradient(135deg, #34d399, #0d9488)", icon: chat },
  { id: "a11", bg: "linear-gradient(135deg, #818cf8, #6366f1)", icon: search },
  { id: "a12", bg: "linear-gradient(135deg, #f87171, #dc2626)", icon: shield },
  { id: "a13", bg: "linear-gradient(135deg, #facc15, #d97706)", icon: star },
  { id: "a14", bg: "linear-gradient(135deg, #e879f9, #a21caf)", icon: rocket },
  { id: "a15", bg: "linear-gradient(135deg, #60a5fa, #1d4ed8)", icon: book },
  { id: "a16", bg: "linear-gradient(135deg, #fcd34d, #b45309)", icon: coin },
  { id: "a17", bg: "linear-gradient(135deg, #86efac, #15803d)", icon: leaf },
  { id: "a18", bg: "linear-gradient(135deg, #fb7185, #be123c)", icon: heart },
  // ── 人形（男/女上半身）· 同一 glyph 配不同底色（允许图标重复，靠配色区分） ──
  { id: "a19", bg: "linear-gradient(135deg, #22d3ee, #0284c7)", icon: userMale },
  { id: "a20", bg: "linear-gradient(135deg, #a78bfa, #6d28d9)", icon: userMale },
  { id: "a21", bg: "linear-gradient(135deg, #34d399, #047857)", icon: userMale },
  { id: "a22", bg: "linear-gradient(135deg, #fb923c, #ea580c)", icon: userMale },
  { id: "a23", bg: "linear-gradient(135deg, #818cf8, #4338ca)", icon: userMale },
  { id: "a24", bg: "linear-gradient(135deg, #64748b, #334155)", icon: userMale },
  { id: "a25", bg: "linear-gradient(135deg, #f472b6, #db2777)", icon: userFemale },
  { id: "a26", bg: "linear-gradient(135deg, #c084fc, #9333ea)", icon: userFemale },
  { id: "a27", bg: "linear-gradient(135deg, #fbbf24, #d97706)", icon: userFemale },
  { id: "a28", bg: "linear-gradient(135deg, #67e8f9, #0891b2)", icon: userFemale },
  { id: "a29", bg: "linear-gradient(135deg, #f87171, #b91c1c)", icon: userFemale },
  { id: "a30", bg: "linear-gradient(135deg, #a3e635, #4d7c0f)", icon: userFemale },
  // ── 机器人 · 同一 glyph 配不同底色 ──
  { id: "a31", bg: "linear-gradient(135deg, #6366f1, #3730a3)", icon: robot },
  { id: "a32", bg: "linear-gradient(135deg, #2dd4bf, #0f766e)", icon: robot },
  { id: "a33", bg: "linear-gradient(135deg, #f59e0b, #b45309)", icon: robot },
  { id: "a34", bg: "linear-gradient(135deg, #38bdf8, #0369a1)", icon: robot },
  { id: "a35", bg: "linear-gradient(135deg, #e879f9, #86198f)", icon: robot },
  { id: "a36", bg: "linear-gradient(135deg, #4ade80, #166534)", icon: robot },
];

/**
 * 群 / 群聊头像（**只给「创建群聊」用**，员工选头像里看不到）：
 *  - 三档人数：2 人 / 3 人 / 4 人，每档 8 个 → 共 24 个；
 *  - 每一档用**一套自己的配色**（2 人=蓝紫、3 人=青绿、4 人=橙粉），档内再换深浅，
 *    这样选头像时不用数人头也能一眼分出「这是几个人的群」；
 *  - id 前 6 个（a37–a42）是历史值，**不能改**（已落库在 dasep_team.avatar 上），
 *    所以 2 人档继续沿用 a37 起编号，3 人/4 人档接在 a45/a53 之后。
 */
export const GROUP_AVATAR_CHOICES: AvatarChoice[] = [
  // ── 2 人（蓝紫系）──
  { id: "a37", bg: "linear-gradient(135deg, #7c9cff, #3b5bdb)", icon: group2 },
  { id: "a38", bg: "linear-gradient(135deg, #818cf8, #4338ca)", icon: group2 },
  { id: "a39", bg: "linear-gradient(135deg, #a5b4fc, #4f46e5)", icon: group2 },
  { id: "a40", bg: "linear-gradient(135deg, #60a5fa, #2563eb)", icon: group2 },
  { id: "a41", bg: "linear-gradient(135deg, #8b93ff, #4c46c8)", icon: group2 },
  { id: "a42", bg: "linear-gradient(135deg, #6d7bff, #3730a3)", icon: group2 },
  { id: "a43", bg: "linear-gradient(135deg, #c4b5fd, #6d28d9)", icon: group2 },
  { id: "a44", bg: "linear-gradient(135deg, #7dd3fc, #1d4ed8)", icon: group2 },
  // ── 3 人（青绿系）──
  { id: "a45", bg: "linear-gradient(135deg, #2dd4bf, #0e7490)", icon: group3 },
  { id: "a46", bg: "linear-gradient(135deg, #34d399, #047857)", icon: group3 },
  { id: "a47", bg: "linear-gradient(135deg, #5eead4, #0d9488)", icon: group3 },
  { id: "a48", bg: "linear-gradient(135deg, #22d3ee, #0e7490)", icon: group3 },
  { id: "a49", bg: "linear-gradient(135deg, #4ade80, #15803d)", icon: group3 },
  { id: "a50", bg: "linear-gradient(135deg, #6ee7b7, #0f766e)", icon: group3 },
  { id: "a51", bg: "linear-gradient(135deg, #a7f3d0, #0e9f6e)", icon: group3 },
  { id: "a52", bg: "linear-gradient(135deg, #67e8f9, #0891b2)", icon: group3 },
  // ── 4 人（橙粉系）──
  { id: "a53", bg: "linear-gradient(135deg, #fb923c, #c2410c)", icon: group4 },
  { id: "a54", bg: "linear-gradient(135deg, #f472b6, #be123c)", icon: group4 },
  { id: "a55", bg: "linear-gradient(135deg, #fbbf24, #b45309)", icon: group4 },
  { id: "a56", bg: "linear-gradient(135deg, #fb7185, #9f1239)", icon: group4 },
  { id: "a57", bg: "linear-gradient(135deg, #fdba74, #ea580c)", icon: group4 },
  { id: "a58", bg: "linear-gradient(135deg, #f9a8d4, #be185d)", icon: group4 },
  { id: "a59", bg: "linear-gradient(135deg, #f59e0b, #b91c1c)", icon: group4 },
  { id: "a60", bg: "linear-gradient(135deg, #fda4af, #9f1239)", icon: group4 },
];

/** 全量目录（含群头像）：avatarById 要能认出**历史数据里可能存在的群头像 id**（员工曾选过也能显示）。 */
const ALL_AVATARS: AvatarChoice[] = [...AVATAR_CHOICES, ...GROUP_AVATAR_CHOICES];

/** 按 id 取头像目录项；未命中（历史数据/目录变更）→ undefined，调用方回退名字映射/默认头像。 */
export function avatarById(id: string | null | undefined): AvatarChoice | undefined {
  if (id === null || id === undefined || id === "") return undefined;
  return ALL_AVATARS.find((a) => a.id === id);
}

/** 群头像候选池（GROUP_AVATAR_CHOICES 全部 24 个：2/3/4 人三档）。 */
const GROUP_IDS = GROUP_AVATAR_CHOICES.map((a) => a.id);

/** 群 / 群聊头像：按名字哈希在群配色里固定取一个 —— 同一群聊每次渲染同色，不同群聊大概率不同色。
 *  哈希命中 3 人/4 人档也正常（历史群没选头像时靠它兜底，视觉上仍是「多人」语义）。 */
export function groupAvatar(name: string): AvatarChoice {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const id = GROUP_IDS[h % GROUP_IDS.length]!;
  return GROUP_AVATAR_CHOICES.find((a) => a.id === id) ?? GROUP_AVATAR_CHOICES[0]!;
}

/** 多人群 glyph（白色线性风格），供「创建群聊」等入口按钮复用（不占头像目录 id）。 */
export const groupGlyph = group2;

/** 员工头像解析（侧栏员工行 / 聊天窗口头部 / 任务行**同一口径**）：自选 avatar → 同名模板 → 默认蓝人形。 */
export function employeeAvatarOf(
  emp: { name: string; avatar?: string | null } | null | undefined,
): { bg?: string; icon: ReactNode } {
  if (emp === null || emp === undefined) return { icon: user };
  return avatarById(emp.avatar) ?? employeeAvatar(emp.name);
}

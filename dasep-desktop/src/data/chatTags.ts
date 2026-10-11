/**
 * 聊天标签（设置 · 参数配置 · 聊天标签）。
 *
 * 聊天消息下方「标签」按钮的选项来源：名称 / 顺序 / 颜色 / 图标。
 * 目前为前端原型数据，尚未落库。
 */

/** 标签色板项。 */
export interface TagPaletteColor {
  /** 色板 id，同时决定 CSS 变量名 `--tag-<id>`（见 styles/variables.scss）。 */
  id: string;
  /** 中文备注（触发按钮 / 提示用）。 */
  label: string;
}

/**
 * 标签色板：8 色相 × 4 明度（灰 / 红 / 橙 / 黄 / 绿 / 青 / 蓝 / 紫）。
 * 数组按「列」排列（每个色相 4 个明度，由浅到深），
 * 选择板按 `grid-auto-flow: column` 铺成 8 列、每列一个色相（灰在最左）。
 */
export const CHAT_TAG_PALETTE: readonly TagPaletteColor[] = [
  { id: "gray-1", label: "浅灰" },
  { id: "gray-2", label: "灰" },
  { id: "gray-3", label: "深灰" },
  { id: "gray-4", label: "炭灰" },
  { id: "red-1", label: "浅红" },
  { id: "red-2", label: "红" },
  { id: "red-3", label: "朱红" },
  { id: "red-4", label: "暗红" },
  { id: "orange-1", label: "浅橙" },
  { id: "orange-2", label: "橙" },
  { id: "orange-3", label: "橘" },
  { id: "orange-4", label: "深橙" },
  { id: "yellow-1", label: "浅黄" },
  { id: "yellow-2", label: "黄" },
  { id: "yellow-3", label: "金黄" },
  { id: "yellow-4", label: "深黄" },
  { id: "green-1", label: "浅绿" },
  { id: "green-2", label: "绿" },
  { id: "green-3", label: "翠绿" },
  { id: "green-4", label: "深绿" },
  { id: "teal-1", label: "浅青" },
  { id: "teal-2", label: "青" },
  { id: "teal-3", label: "蓝绿" },
  { id: "teal-4", label: "深青" },
  { id: "blue-1", label: "浅蓝" },
  { id: "blue-2", label: "蓝" },
  { id: "blue-3", label: "宝蓝" },
  { id: "blue-4", label: "深蓝" },
  { id: "purple-1", label: "浅紫" },
  { id: "purple-2", label: "紫" },
  { id: "purple-3", label: "紫罗兰" },
  { id: "purple-4", label: "深紫" },
];

/** 色板 id → CSS 变量名（色块 / 圆点取色用）。 */
export const tagColorVar = (id: string) => `--tag-${id}`;

/** 聊天标签定义。 */
export interface ChatTag {
  /** 内部稳定 id（自动生成、不对外）：React key 与选中态用，用户不可见也不可改。 */
  id: string;
  /** 主键：用户可自己输入，标签在数据里的唯一标识；**保存时必须非空且唯一**。 */
  key: string;
  /** 标签名（界面限制 ≤6 字）。 */
  name: string;
  /** 显示顺序，升序排列。 */
  order: number;
  /** 色板 id（CHAT_TAG_PALETTE 中的某项）。 */
  color: string;
  /** 图标键（components/icons.tsx 中 ICONS 的键）。 */
  icon: string;
}

/** 图标可选项：列出 components/icons.tsx 中 ICONS 的全部键（系统自绘 SVG，无第三方图标库）。 */
export const CHAT_TAG_ICONS = [
  "tag",
  "bookmark",
  "filetext",
  "filecheck",
  "folder",
  "folderplus",
  "book",
  "layers",
  "bulb",
  "alert",
  "info",
  "bolt",
  "sparkles",
  "activity",
  "chart",
  "key",
  "lock",
  "shield",
  "sliders",
  "gear",
  "db",
  "mail",
  "bell",
  "link",
  "translate",
  "summary",
  "check",
  "merge",
  "swap",
  "window",
  "windowsquare",
  "user",
  "search",
  "eye",
  "eyeoff",
  "download",
  "share",
  "reply",
  "context",
  "save",
  "copy",
  "refresh",
  "house",
  "arrow",
  "pencil",
  "send",
  "chat",
  "like",
  "dislike",
  "wifi",
  "plus",
  "x",
  "close",
  "down",
  "trash",
] as const;

/** 默认聊天标签（config.yml 无 `chatTags` 时使用；绿 / 黄 / 红 三档语义色）。 */
export const DEFAULT_CHAT_TAGS: ChatTag[] = [
  { id: "raw", key: "raw", name: "原始材料", order: 1, color: "green-3", icon: "filetext" },
  { id: "review", key: "review", name: "待复核", order: 2, color: "yellow-3", icon: "bulb" },
  { id: "key", key: "key", name: "重点条款", order: 3, color: "red-3", icon: "alert" },
];

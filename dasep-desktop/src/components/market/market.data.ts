/**
 * 应用市场（market）数据与类型 —— 纯数据，无 React、无浏览器 API。
 *
 * 三个 tab 均为 **DB 驱动**（不再使用静态 mock）：
 * - 提示词（prompt）tab：host/dasep-prompt-market 的 dasep_prompt 表（listPrompts），
 *   {@link promptToMarketItem}；
 * - 技能（skill）tab：host/dasep-skill-installer 的 dasep_skill 表（listInstalledSkills），
 *   {@link skillToMarketItem}；
 * - 连接器（conn）tab：host/dasep-connector-market 的 dasep_connector_profile（类型目录，
 *   含预置 bundled）+ dasep_connector_instance（用户实例），{@link profileToMarketItem}。
 */

import type { PromptRecord, SkillRecord, ConnectorProfile, ConnectorInstance, MarketItemRecord } from "@dasep-ai/common";

/** 内容类型。employee = 模块插件注册的市场 tab（数字员工市场，S27）；plugins = 壳内置第 4 tab（S28，DSH 插件管理）。 */
export type MarketKind = "prompt" | "skill" | "conn" | "employee" | "plugins";

/** 来源：官方 / 团队市场 / 社区市场。 */
export type MarketSource = "官方" | "团队" | "社区";

/** 安装状态：未安装 / 已安装 / 待更新 / 连接中（连接器创建后探测中）/ 连接失败 / 已停用。 */
export type MarketState = "not" | "installed" | "update" | "connecting" | "failed" | "disabled";

/** 「＋ 新加」弹出层的五种动作（插件 = 打开安装弹窗，S28）。 */
export type CreateKind = "prompt" | "upload" | "conn" | "plugin";

/** 一级 tab（内容类型）。 */
export type MarketTab = MarketKind;

/** 二级 tab（来源筛选 + 已安装 + 待审核）。 */
export type MarketSourceFilter = "all" | MarketSource | "installed" | "pending";

/** 一条市场内容。 */
export interface MarketItem {
  id: string;
  kind: MarketKind;
  source: MarketSource;
  /** 初始状态；运行期安装状态由页面状态覆盖。 */
  state: MarketState;
  name: string;
  /** 「官方 · v1.3.0」这类元信息。 */
  meta: string;
  desc: string;
  /** 安装 / 接入次数（已格式化）。仅连接器为真实实例计数；技能/提示词暂无计数，UI 不展示。 */
  installs: string;
  /** marketIcons 图标键。 */
  icon: string;
  /** 社区提交、尚未审核上架的条目（供「待审核」筛选）。 */
  pending?: boolean;
  /** 是否允许卸载（卸载 = 删除）。系统内置技能 false；其余默认 true。 */
  canRemove?: boolean;
  /** 提示词模板正文（DB 驱动条目由 promptToMarketItem 带出，详情弹窗展示用）。 */
  content?: string;
  /** 连接器：该类型下唯一实例的显示名（卡片标题用它，与编辑弹窗里的名称保持一致）；无实例 / 多实例不填。 */
  instanceName?: string;
}

/** 三个卡片组件共用的 props。 */
export interface MarketCardProps {
  item: MarketItem;
  state: MarketState;
  /** 安装 / 更新 / 接入：把该条目置为「已安装」。 */
  onInstall: (id: string) => void;
  /** 打开该条目的详情弹窗。 */
  onDetail: (item: MarketItem) => void;
  /** 卡片「使用」：把提示词 / 技能交接到聊天输入框（与输入 `/` 选中效果一致）。
   *  仅已安装条目在卡片 hover 时浮现；连接器卡片不传。 */
  onUse?: (item: MarketItem) => void;
  /** 连接器卡片「接入」：打开创建实例表单并落库（区别于 onInstall 的本地乐观翻转）。
   *  仅 conn 卡片使用；其余卡片不传（走 onInstall）。 */
  onConnect?: (item: MarketItem) => void;
  /** 已安装项的启用状态（卡片 ⋯ 菜单「停用 / 启用」；undefined = 不渲染菜单，如连接器）。 */
  enabled?: boolean;
  onToggleEnabled?: (enabled: boolean) => void;
  /** ⋯ 菜单「编辑」（打开编辑弹层）。 */
  onEdit?: (item: MarketItem) => void;
  /** ⋯ 菜单「卸载」（父级统一确认弹窗；系统内置技能不传）。 */
  onRemove?: (item: MarketItem) => void;
  /** ⋯ 菜单首项（连接器卡片的「接入」= 打开创建实例表单；技能/提示词不传）。 */
  onAddItem?: (item: MarketItem) => void;
  /** 企业态资产审核态：granted=可用；pending=审核中（卡片角标 + 不可用）；rejected=被拒。 */
  authState?: "granted" | "pending" | "rejected";
}

/** 详情弹窗（MarketDetail 壳）的共用 props：安装动作 + 右上 switch / ⋯ 菜单。
 *  连接器不传 enabled/菜单（连接器用实例启用/停用，见 ConnectorDetail）。 */
export interface MarketDetailProps {
  state: MarketState;
  onInstall: (id: string) => void;
  /** 已安装项的启用状态（undefined = 不显示 switch）。 */
  enabled?: boolean;
  onToggleEnabled?: (enabled: boolean) => void;
  /** ⋯ 菜单「编辑」（打开编辑弹层）。 */
  onEdit?: () => void;
  /** ⋯ 菜单「卸载」（删除；系统内置技能由调用方传 undefined 隐藏）。 */
  onRemove?: () => void;
}

/** 「＋ 新加」创建 / 上传表单提交后的产出：把新条目加入市场列表。 */
export interface CreatedPrompt {
  name: string;
  desc: string;
  body: string;
  /** 详情 ⋯ 菜单「编辑」= 覆盖更新同名提示词（host 允许同名 update；name 不变）。 */
  update?: boolean;
}
export interface CreatedConn {
  /** 选中的连接器类型（dasep_connector_profile.code，如 mcp-memory）。 */
  profileCode: string;
  /** MCP namespace（serverName，作用域内唯一）。 */
  serverName: string;
  /** 实例展示名。 */
  name: string;
  transport: "stdio" | "streamable-http";
  /** 实际配置：stdio{command,args,env} / http{url,headers}。 */
  config: Record<string, unknown>;
  /** 凭据引用（P0 可空；secret 字段暂存 config 内）。 */
  credentialRef?: string;
}
export interface CreatedUpload {
  name: string;
  file: string;
  /** Tauri「点击选择」返回的本地绝对路径（宿主直接读文件，主通道）。 */
  filePath?: string;
  /** 浏览器回退（拖拽 / input file）：File 读出的 base64，≤16MB 才允许。 */
  bytesB64?: string;
  /** 详情 ⋯ 菜单「编辑」= 覆盖更新同名技能（host 允许同名覆盖；bundled 拒绝）。 */
  update?: boolean;
}

/** 一级 tab：字前带颜色小点，颜色沿用市场语义色（提示词=品牌蓝，技能=紫，连接器=青，插件=绿）。 */
export const MARKET_TABS: { id: MarketTab; label: string; color: string }[] = [
  { id: "prompt", label: "提示词", color: "#6d7bff" },
  { id: "skill", label: "技能", color: "#a78bfa" },
  { id: "conn", label: "连接器", color: "#22d3ee" },
  { id: "plugins", label: "插件", color: "#10b981" },
];

/** 二级 tab（来源筛选）；「已安装」按安装状态筛，「待审核」为社区提交暂未上架的内容。 */
export const MARKET_SOURCES: { id: MarketSourceFilter; label: string }[] = [
  { id: "all", label: "全部来源" },
  { id: "官方", label: "官方" },
  { id: "团队", label: "团队市场" },
  { id: "社区", label: "社区市场" },
  { id: "installed", label: "已安装" },
  { id: "pending", label: "待审核" },
];

/** 市场内容样例数据（对齐 design/market.html）—— 已全部 DB 驱动，此常量保留仅供类型示例参考，不再作为数据源。 */
// 注：提示词/技能/连接器三 tab 数据源均为应用业务库（dasep.db）对应表，见文件头注释。
// 不再维护静态 mock（c-* 业务系统连接器样例已移除 —— 连接器 = 用户客户端直连三方 MCP server，
// 与 DSH 侧 @deepseek-ai/dsh-mcp-client 配置条目一一对应，见 host/dasep-connector-market.ts）。

/** DB 技能来源 → 市场来源标签（bundled=内置官方 / user=用户自装→团队；其余预留）。 */
function sourceLabel(source: string): MarketSource {
  if (source === "bundled" || source === "official") return "官方";
  if (source === "user" || source === "team") return "团队";
  return "社区";
}

/**
 * dasep_skill 记录 → 市场卡片条目（技能 tab 的 DB 驱动映射）。
 * P0：DB 无评分 / 安装次数字段，rate 固定 5.0、installs 用 0（后续展示从 DB 补字段）。
 */
export function skillToMarketItem(rec: SkillRecord): MarketItem {
  const source = sourceLabel(rec.source);
  return {
    id: `db-${rec.name}`,
    kind: "skill",
    source,
    state: rec.state === "installed" ? "installed" : rec.state === "update" ? "update" : "not",
    name: rec.name,
    meta: `${source} · v${rec.version}`,
    desc: rec.description,
    installs: "0",
    icon: "docdown",
    canRemove: rec.source !== "bundled",
    ...(rec.state === "pending" ? { pending: true } : {}),
  };
}

/**
 * dasep_prompt 记录 → 市场卡片条目（提示词 tab 的 DB 驱动映射）。
 * P0：DB 无评分 / 安装次数字段，rate 固定 5.0、installs 用 0（后续展示从 DB 补字段）。
 */
export function promptToMarketItem(rec: PromptRecord): MarketItem {
  const source = sourceLabel(rec.source);
  return {
    id: `db-${rec.name}`,
    kind: "prompt",
    source,
    state: rec.state === "pending" ? "not" : "installed",
    name: rec.name,
    meta: `${source} · v${rec.version}`,
    desc: rec.description,
    installs: "0",
    icon: "sparkle",
    content: rec.content,
    ...(rec.state === "pending" ? { pending: true } : {}),
  };
}

/**
 * dasep_connector_profile（类型目录）→ 市场卡片条目（连接器 tab 的 DB 驱动映射）。
 * 卡片状态由该类型下的实例决定：有实例（任意状态）→ installed，否则 not。
 * P0：DB 无评分 / 安装次数字段，rate 固定 5.0、installs 用实例数（后续展示从 DB 补字段）。
 */
/** 连接器卡片市场态：按该类型下实例的真实连接态聚合（不再是「有实例即已连接」）——
 *  enabled → 已连接；failed → 连接失败；created → 连接中…；disabled → 已停用；无实例 → 未接入。
 *  profileToMarketItem（卡片条目）与 Market.refreshConnectors（states 覆盖表）共用，防止两处口径漂移。 */
export function connMarketState(instances: readonly ConnectorInstance[], profileCode: string): MarketState {
  const s = instances.filter((i) => i.profileCode === profileCode).map((i) => i.state);
  return s.includes("enabled")
    ? "installed"
    : s.includes("failed")
      ? "failed"
      : s.includes("created")
        ? "connecting"
        : s.includes("disabled")
          ? "disabled"
          : "not";
}

export function profileToMarketItem(profile: ConnectorProfile, instances: readonly ConnectorInstance[]): MarketItem {
  const source = sourceLabel(profile.source);
  const mine = instances.filter((i) => i.profileCode === profile.code);
  const state = connMarketState(instances, profile.code);
  return {
    id: `db-${profile.code}`,
    kind: "conn",
    source,
    state,
    // 卡片标题：恰好一个实例时直接显示实例名（与「编辑连接器」弹窗里的名称一致）；
    // 无实例 / 多实例显示类型名，多实例在 meta 里标注数量。
    name: profile.name,
    instanceName: mine.length === 1 ? mine[0].name : undefined,
    meta: mine.length > 1 ? `${source} · v${profile.version} · ${mine.length} 个实例` : `${source} · v${profile.version}`,
    desc: profile.description,
    installs: mine.length > 0 ? String(mine.length) : "0",
    icon: profile.icon ?? "plug",
  };
}

/**
 * 模块注册的市场商品（数字员工模板，S27）→ 市场卡片条目。
 * 采纳态（adopted）→ installed；未采纳 → not。id 直接用模板 UUID（模块 RPC 采纳入参）。
 */
export function employeeToMarketItem(rec: MarketItemRecord): MarketItem {
  const source = rec.source === "cloud" ? "社区" : "官方";
  return {
    id: rec.id,
    kind: "employee",
    source,
    state: rec.adopted ? "installed" : "not",
    name: rec.name,
    meta: `${source} · 模板${rec.model !== "" ? ` · ${rec.model}` : ""}`,
    desc: rec.description ?? rec.role,
    installs: rec.adoptedCount !== undefined && rec.adoptedCount > 0 ? String(rec.adoptedCount) : "0",
    icon: "user",
    // 采纳后员工归「数字员工」工作区管理；市场卡片不提供卸载/停用（避免双入口语义混乱）
    canRemove: false,
  };
}

/**
 * 前端 Bundle 契约（defineBundle + BundleContext + 装配清单）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §7。
 * 装配实现位于 dasep-desktop/src/engine（bootstrap/createApp）。
 */

import type { LocatedView } from '../permission-approval'
import type { FormRef } from '../chat/formRef.ts'
import type { ComponentType } from 'react'

/** 模块市场卡片组件 props（壳网格直接把 listEndpoint 的 {@link MarketItemRecord} 喂给 card）。 */
export interface MarketCardContributionProps {
  item: MarketItemRecord;
  /** not = 未采纳；installed = 已采纳。 */
  state: 'not' | 'installed';
  /** 采纳（调 adoptEndpoint）。 */
  onAdopt: (id: string) => void;
  /** 打开该条目的详情弹层。 */
  onDetail: (item: MarketItemRecord) => void;
  /** 企业态资产审核态（undefined = 单机态不打标）。 */
  authState?: 'granted' | 'pending' | 'rejected';
}

/** 模块市场详情弹层组件 props。 */
export interface MarketDetailContributionProps {
  record: MarketItemRecord;
  adopted: boolean;
  onAdopt: (id: string) => void;
  onClose: () => void;
}

export interface Bundle {
  id: string;                 // "dasep.business"（域名式，moduleId 取 manifest.id 去掉 dasep- 前缀）
  version: string;
  requires?: string[];        // 依赖 bundle（被依赖者先装配）
  activate?(ctx: BundleContext): void;
}

export interface Workspace {
  id: string;
  caption: string;
  module: string;
  /** 顶部/菜单图标键（对应 dasep-component ICONS）；由模块注册时提供。 */
  icon?: string;
  /** 懒加载页面组件（模块默认导出）；由壳在渲染时调用。 */
  load?: () => Promise<{ default: unknown }>;
}

export interface View {
  id: string;
  title: string;
  position: 'left' | 'top' | 'right';
  /** 关联的 workspace.module —— 决定点击菜单打开哪个页面。 */
  module?: string;
}

export interface Command {
  id: string;
  title: string;
  run: () => void;
}

/** 模块插件贡献的设置页：插入壳（dasep-desktop）设置弹窗左侧菜单 + 右侧页面。 */
export interface Setting {
  id: string;
  label: string;
  subtitle?: string;
  /** 壳 ICONS 键（渲染左侧图标）；缺省回落默认图标。 */
  icon?: string;
  /** 懒加载设置页组件（模块默认导出）。 */
  load: () => Promise<{ default: unknown }>;
}

/**
 * 聊天输入框 `#` 弹窗的**动态数据源**（模块装配时注入，壳合并展示）。
 *
 * 模块把「自己可被 `#` 引用的业务表单目录」封装成源注入；壳在 `#` 弹层打开时
 * 加载全部注入的源并**合并**（多插件同 `#` 按注入顺序排列），不写死任何目录。
 */
export interface RefSource {
  id: string;
  /** 来源抬头前缀（如「全域数映」）；展示 / 引用 `src` 时用。 */
  label: string;
  /** 加载候选源：`search` 供 `#` 检索，`formRefs` 供 `#表单名` 引用编解码。 */
  load: () => Promise<{
    search: (keyword: string) => readonly LocatedView[];
    formRefs: () => readonly FormRef[];
  }>;
}

/**
 * 首页块的通用 props（壳统一注入，模块按需取用）。
 *
 * ★ 2026-11-23：首页块此前是"零 props"组件 —— 块内任何「打开某页 →」都只能是死元素
 *   （壳不传导航，模块也拿不到壳的路由）。这里补一条最小契约：块只要能跳到壳内页面，
 *   就别自己再造一套"打开入口"。
 */
export interface HomeBlockProps {
  /**
   * 跳到壳内页面：页面 id 与 `App.tsx` 的 `page` 路由一致
   * （`approvals` = 审批中心独立页、`settings` = 设置页、`market` = 市场、workspace id 如 `biz.overview`）。
   * 壳未注入（非桌面宿主 / 单测）时为 undefined，块必须降级成不可点。
   */
  onOpenPage?: (pageId: string) => void;
}

/**
 * 首页桌面块（工作区卡片）—— 模块装配时注入，壳在首页按注册顺序纵向渲染。
 *
 * 任何模块都能注册（dasep-business 的「审批中心」、自动化/知识库的首页卡片…），
 * 多插件注册同框时按 `order` 从小到大排列，缺省保持注册顺序。壳侧不写死任何首页块。
 *
 * 块组件收到 {@link HomeBlockProps}（壳统一注入，模块按需声明）。
 */
export interface HomeBlock {
  id: string;
  /** 来源模块（moduleId，如 business）；展示 / 溯源用。 */
  module?: string;
  /** 排序：数字越小越靠上；缺省按注册顺序（稳定序）。 */
  order?: number;
  /** 懒加载首页块组件（模块默认导出；收到 {@link HomeBlockProps}）。 */
  load: () => Promise<{ default: ComponentType<HomeBlockProps> }>;
}

/**
 * 市场页 tab 贡献（模块插件注册，壳市场页动态渲染）。
 *
 * 提示词 / 技能 / 连接器是壳内置 tab；模块插件（如 dasep-employee 的数字员工市场）
 * 通过 `ctx.registerMarket` 注入新 tab。壳只消费两个 RPC 端点名：
 * - `listEndpoint`（dasepRPC 斜杠格式）：返回 {@link MarketItemRecord}[]；
 * - `adoptEndpoint`（输入 `{ id }`）：把市场商品采纳为自己的资产，返回 `{ ok, message? }`。
 * 数据/采纳实现完全归模块，壳侧不写死任何模块市场内容。
 */
export interface MarketContribution {
  /** tab id（如 'employee'）。 */
  id: string;
  /** tab 标题（如「数字员工」）。 */
  label: string;
  /** tab 圆点色（沿用市场语义色系）。 */
  color: string;
  /** 来源模块（moduleId，如 employee）；溯源展示用。 */
  module: string;
  /** 列表数据端点（dasepRPC 斜杠格式，如 dasep-employee/employee/listMarket）。 */
  listEndpoint: string;
  /** 采纳端点（dasepRPC 斜杠格式，输入 { id } → { ok, message?, assetId? }）。 */
  adoptEndpoint: string;
  /** 模块自带的列表卡片 / 详情组件（可选）：壳市场页按注册渲染，壳不写死任何模块市场 UI。 */
  components?: {
    card?: ComponentType<MarketCardContributionProps>;
    detail?: ComponentType<MarketDetailContributionProps>;
  };
}

/** 模块市场商品记录（壳映射成市场卡片的最小契约；字段对齐 dasep_employee_market 表）。 */
export interface MarketItemRecord {
  id: string;
  name: string;
  /** 角色职责一句话。 */
  role: string;
  /** 人设（persona）正文。 */
  persona: string;
  /** 模型（'' = 未指定，跟随装配默认）。 */
  model: string;
  /** 能力白名单。 */
  capabilityAllowlist: string[];
  /**
   * P4(S32) 语义技能标签（选人匹配用；与 capabilityAllowlist 不同 —— 后者是**工具名**白名单，
   * 这里是「擅长什么」的语义词，如「内容运营」「数据分析」）。可选：非员工市场没有此字段。
   */
  capabilityTags?: string[];
  /** 商品来源：内置 / 云端。 */
  source: 'bundled' | 'cloud';
  /** 是否已被采纳（是否已生成对应资产）。 */
  adopted: boolean;
  /** 卡片描述（无则回落 role）。 */
  description?: string;
  /** 采纳次数（展示用，可选）。 */
  adoptedCount?: number;
}

export interface BundleContext {
  registerWorkspace(w: Workspace): void;
  registerView(v: View): void;
  registerCommand(c: Command): void;
  registerSetting(s: Setting): void;
  registerRefSource(s: RefSource): void;
  registerHomeBlock(b: HomeBlock): void;
  registerMarket(m: MarketContribution): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
}

/**
 * 前端 Bundle 契约（defineBundle + BundleContext + 装配清单）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §7。
 * 装配实现位于 dasep-desktop/src/engine（bootstrap/createApp）。
 */

import type { LocatedView } from '../permission-approval'
import type { FormRef } from '../chat/formRef.ts'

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
 * 首页桌面块（工作区卡片）—— 模块装配时注入，壳在首页按注册顺序纵向渲染。
 *
 * 任何模块都能注册（dasep-business 的「审批中心」、自动化/资料库的首页卡片…），
 * 多插件注册同框时按 `order` 从小到大排列，缺省保持注册顺序。壳侧不写死任何首页块。
 */
export interface HomeBlock {
  id: string;
  /** 来源模块（moduleId，如 business）；展示 / 溯源用。 */
  module?: string;
  /** 排序：数字越小越靠上；缺省按注册顺序（稳定序）。 */
  order?: number;
  /** 懒加载首页块组件（模块默认导出）。 */
  load: () => Promise<{ default: unknown }>;
}

export interface BundleContext {
  registerWorkspace(w: Workspace): void;
  registerView(v: View): void;
  registerCommand(c: Command): void;
  registerSetting(s: Setting): void;
  registerRefSource(s: RefSource): void;
  registerHomeBlock(b: HomeBlock): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
}

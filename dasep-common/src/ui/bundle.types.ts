/**
 * 前端 Bundle 契约（defineBundle + BundleContext + 装配清单）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §7。
 * 装配实现位于 dasep-desktop/src/engine（bootstrap/createApp）。
 */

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

export interface BundleContext {
  registerWorkspace(w: Workspace): void;
  registerView(v: View): void;
  registerCommand(c: Command): void;
  registerSetting(s: Setting): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
}

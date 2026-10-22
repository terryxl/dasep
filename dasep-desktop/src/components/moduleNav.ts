/**
 * 模块插件导航项（由 App 从 registry.views() 构建，透传给导航组件渲染）。
 * 对应 dasep-common 契约中的 View（position: left 的菜单项）→ 打开关联的 Workspace。
 */
export interface ModuleNavItem {
  /** view id（如 automation.menu） */
  id: string;
  /** 菜单显示名（view.title） */
  title: string;
  /** 当前是否处于该模块页面（高亮） */
  active: boolean;
  /** 点击打开关联模块页面 */
  onClick: () => void;
}

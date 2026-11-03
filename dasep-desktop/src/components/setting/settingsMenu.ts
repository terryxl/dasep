/**
 * 设置弹窗左侧菜单 —— 每项对应右侧一个独立页面。
 *
 * `id` 是 pages/setting（及 pages/manage）下页面的路由键，见 SettingsModal 的 PAGES 映射；
 * `label`/`subtitle` 与页面顶栏文案保持一致。
 *
 * `name` 是**该设置页自声明的 name**（与对应页面组件 `export const name` 一致），供
 * dasep.modules.yml 的 builtin.excludes 排除（不显示/不加载）。规范：设置页用 setting- 前缀。
 */

export interface SettingMenuItem {
  /** 页面标识（路由键）。 */
  id: string;
  /** 该设置页自声明的 name（对应页面组件 export const name；供 builtin.excludes 排除）。 */
  name: string;
  /** 菜单显示名，也是右侧页面大标题。 */
  label: string;
  /** 右侧页面小标题。 */
  subtitle: string;
  /** components/icons.tsx 中 ICONS 的键。 */
  icon: string;
}

export const settingsMenu: SettingMenuItem[] = [
  { id: "general", name: "setting-general", label: "通用", subtitle: "基础显示与默认工作空间", icon: "windowsquare" },
  { id: "model", name: "setting-model", label: "模型与智能", subtitle: "主模型、推理强度与快捷唤起", icon: "sparkles" },
  { id: "prompt", name: "setting-prompt", label: "我的提示词", subtitle: "我的提示词 · 快捷唤起与指令栏", icon: "arrow" },
  { id: "skill", name: "setting-skill", label: "我的技能", subtitle: "我的技能 · 技能运行与执行控制", icon: "bolt" },
  { id: "connector", name: "setting-connector", label: "我的连接器", subtitle: "我的连接器 · 外部系统接入与授权", icon: "link" },
  { id: "preference", name: "setting-preference", label: "我的偏好", subtitle: "我的偏好配置（JSON 编辑）", icon: "user" },
  { id: "memory", name: "setting-memory", label: "记忆管理", subtitle: "主程序长期记忆条目治理 · 人改优先于自动蒸馏", icon: "bookmark" },
  { id: "params", name: "setting-params", label: "系统管理", subtitle: "系统参数与运行配置", icon: "sliders" },
  { id: "manage", name: "setting-manage", label: "管理中心", subtitle: "角色、数据域授权与系统设置", icon: "key" },
  { id: "about", name: "setting-about", label: "关于", subtitle: "版本、许可与安全合规", icon: "info" },
];

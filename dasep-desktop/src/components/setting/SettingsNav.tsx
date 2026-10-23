import { ICONS } from "@dasep-ai/component"
import styles from "../../styles/settings-modal.module.scss";
import type { SettingMenuItem } from "./settingsMenu";

/**
 * SettingsNav —— 设置弹窗左侧菜单（独立组件）。
 * 菜单项由 SettingsModal 注入（壳内置 + 模块插件贡献的设置页），
 * 本组件只负责渲染菜单项与当前高亮，点击回调交给 SettingsModal 切换右侧页面。
 */
export default function SettingsNav({
  active,
  onSelect,
  items,
}: {
  active: string;
  onSelect: (id: string) => void;
  items: SettingMenuItem[];
}) {
  return (
    <nav className={styles.winNav}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={active === item.id ? `${styles.wnItem} ${styles.on}` : styles.wnItem}
          onClick={() => onSelect(item.id)}
        >
          {ICONS[item.icon] ?? ICONS["sliders"]}
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  );
}

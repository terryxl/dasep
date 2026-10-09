import { ICONS } from "../icons";
import styles from "../../styles/settings-modal.module.scss";
import { settingsMenu } from "./settingsMenu";

/**
 * SettingsNav —— 设置弹窗左侧菜单（独立组件）。
 * 只负责渲染菜单项与当前高亮，点击回调交给 SettingsModal 切换右侧页面。
 */
export default function SettingsNav({
  active,
  onSelect,
}: {
  active: string;
  onSelect: (id: string) => void;
}) {
  return (
    <nav className={styles.winNav}>
      {settingsMenu.map((item) => (
        <button
          key={item.id}
          type="button"
          className={active === item.id ? `${styles.wnItem} ${styles.on}` : styles.wnItem}
          onClick={() => onSelect(item.id)}
        >
          {ICONS[item.icon]}
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  );
}

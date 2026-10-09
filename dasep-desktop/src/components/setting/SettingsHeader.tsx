import type { ReactNode } from "react";
import styles from "../../styles/settings-modal.module.scss";

/**
 * SettingsHeader —— 设置弹窗右侧页面的顶栏：大标题 + 小标题。
 * 每个设置页面（pages/setting、pages/manage）用它拼出顶部；
 * 右侧动作位 `action` 可选（如模型页的「添加自定义模型」），不传则为空。
 */
export default function SettingsHeader({
  title,
  subtitle,
  action,
  center,
}: {
  title: string;
  subtitle: string;
  /** 顶栏右侧动作（如模型页的「添加自定义模型」）。 */
  action?: ReactNode;
  /** 顶栏居中区域（如模型页的「企业 / 个人」tab 切换）。 */
  center?: ReactNode;
}) {
  return (
    <div className={styles.wmHead}>
      <div>
        <div className={styles.wmTitle}>{title}</div>
        <div className={styles.wmSub}>{subtitle}</div>
      </div>
      {center !== undefined && <div className={styles.wmCenter}>{center}</div>}
      {action !== undefined && <div className={styles.wmSide}>{action}</div>}
    </div>
  );
}

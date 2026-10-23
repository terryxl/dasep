/**
 * 消息多选底部动作条（通用、与聊天窗口解耦）。
 *
 * 多选模式下贴在聊天内容区底部、100% 宽。左侧显示已选条数，右侧放批量动作按钮
 * （删除 / 后续分享等）。动作由外层通过 actions 注入，本组件不关心业务。
 */
import styles from "./message-selection.module.scss";
import { ICONS } from "@dasep-ai/component"

export interface SelectionAction {
  key: string;
  label: string;
  /** 可选图标键（components/icons.tsx 中 ICONS 的键）。 */
  icon?: string;
  danger?: boolean;
  favorite?: boolean;
  onClick: () => void;
}

export default function MessageSelectionBar({
  count,
  actions,
  onClose,
}: {
  count: number;
  actions: readonly SelectionAction[];
  onClose: () => void;
}) {
  return (
    <div className={styles.bar} role="region" aria-label="批量操作">
      <div className={styles.inner}>
        <div className={styles.left}>
          <span className={styles.count}>已选 {count} 条</span>
        </div>
        <div className={styles.right}>
          {actions.map((a) => (
            <button
              key={a.key}
              type="button"
              className={`${styles.btn} ${a.danger ? styles.danger : ""} ${a.favorite ? styles.favorite : ""}`}
              onClick={a.onClick}
            >
              {a.icon && <span className={styles.btnIcon}>{ICONS[a.icon]}</span>}
              {a.label}
            </button>
          ))}
        </div>
        <button type="button" className={styles.close} aria-label="关闭" onClick={onClose}>
          ✕
        </button>
      </div>
    </div>
  );
}

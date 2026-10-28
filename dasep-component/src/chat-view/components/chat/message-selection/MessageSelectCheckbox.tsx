/**
 * 消息多选 checkbox（通用）。
 *
 * 仅在多选模式下渲染；由外层（聊天记录）按消息角色决定放在模型回复前还是用户消息后。
 * 自身只负责外观与点击上报，不持有选中状态。
 */
import styles from "./message-selection.module.scss";

export default function MessageSelectCheckbox({
  checked,
  onToggle,
}: {
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <label className={styles.check} data-checked={checked || undefined}>
      <input
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        onClick={(e) => e.stopPropagation()}
      />
      <span className={styles.box} aria-hidden>
        {checked && (
          <svg viewBox="0 0 12 12" width="10" height="10">
            <path d="M2.5 6.5 5 9l4.5-5.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
    </label>
  );
}

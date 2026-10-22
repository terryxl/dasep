import { useEffect, type ReactNode } from "react";
import { Overlay } from "dasep-component"
import { ICONS } from "dasep-component"
import styles from "../../styles/market.module.scss";

/**
 * MarketCreateDialog —— 「新加」四个创建 / 上传表单共用的弹层底座。
 *
 * 居中模态（复用公共 `Overlay`）：头部=类型色点 + 标题 + ✕，正文由子组件以
 * `children` 传入，底部=取消 + 主提交。关闭只有 ✕ / 取消 / Esc 三条路
 * （点遮罩不关闭，与 ConfirmDialog / CreateProjectDialog 一致）。
 */
export default function MarketCreateDialog({
  title,
  color,
  submitLabel,
  canSubmit,
  busy = false,
  error = null,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  /** 类型强调色（头部小点）。 */
  color: string;
  submitLabel: string;
  canSubmit: boolean;
  busy?: boolean;
  error?: string | null;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <Overlay>
      <div className={styles.cdPanel} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.cdHead}>
          <span className={styles.cdDot} style={{ background: color }} />
          <span className={styles.cdTitle}>{title}</span>
          <button className={styles.cdClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.cdBody}>{children}</div>

        {error && <div className={styles.cdError}>{error}</div>}

        <div className={styles.cdFoot}>
          <button className={styles.cdGhost} disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className={styles.cdPrimary} disabled={!canSubmit || busy} onClick={onSubmit}>
            {busy ? "提交中…" : submitLabel}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
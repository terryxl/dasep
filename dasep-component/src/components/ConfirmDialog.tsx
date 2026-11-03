/**
 * ConfirmDialog —— 通用「确认 / 取消」确认弹窗（基于公共 Overlay 蒙层）。
 *
 * 用于需要二次确认的破坏性操作（如「移除工作空间」）：标题 + 说明 + 取消 / 确认。
 * 关闭有三条路：右上角 ✕、取消、Esc（与 CreateProjectDialog 同款）。
 */

import { useEffect, type ReactNode } from "react";
import { ICONS } from "./icons";
import Overlay from "./Overlay";
import { getDefaultLogger } from "@dasep-ai/common";
import styles from "../styles/confirm-dialog.module.scss";

const log = getDefaultLogger("dasep-ui.confirm-dialog");

interface Props {
  /** 弹窗标题。 */
  title: string;
  /** 说明文字（可含加粗等内联节点）。 */
  description?: ReactNode;
  /** 确认按钮文案，默认「确认」。 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」。 */
  cancelText?: string;
  /** 确认按钮是否为危险操作样式（红色）。 */
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmDialog({
  title,
  description,
  confirmText = "确认",
  cancelText = "取消",
  danger = false,
  onConfirm,
  onCancel,
}: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 捕获阶段拦截：别连带关闭底层弹层
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <Overlay>
      <div className={styles.panel} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.head}>
          <span className={styles.title}>{title}</span>
          <button className={styles.close} aria-label="关闭" onClick={onCancel}>
            {ICONS["x"]}
          </button>
        </div>

        {description && <div className={styles.body}>{description}</div>}

        <div className={styles.footer}>
          <button className={styles.ghost} onClick={onCancel}>
            {cancelText}
          </button>
          <button
            className={danger ? `${styles.primary} ${styles.danger}` : styles.primary}
            onClick={() => {
              log.info("确认弹窗：用户确认", {
                op: "confirm",
                where: "components/ConfirmDialog.tsx#onConfirm",
                fields: { title },
              });
              onConfirm();
            }}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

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
  /**
   * 结构化明细（列表 / 分组）。渲染在说明下方、独立可滚动区。
   *
   * 用于「删除前把影响逐项摊开」这类需要较长清单的场景（如数字员工删除预览）：
   * 这里只负责排版容器，内部用 `<h4>` / `<ul>` / `<li>` / `<code>` 即可获得统一样式
   * （见 confirm-dialog.module.scss 的 `.details` 后代规则），调用方不必自带样式。
   */
  children?: ReactNode;
  /** 确认按钮文案，默认「确认」。 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」。 */
  cancelText?: string;
  /** 确认按钮是否为危险操作样式（红色）。 */
  danger?: boolean;
  /** 禁用确认（如预览发现阻断原因）；禁用时 title 提示原因。 */
  confirmDisabled?: boolean;
  /** 确认禁用的原因（鼠标悬停提示）。 */
  confirmDisabledReason?: string;
  /** 面板宽度（px），默认 420；长清单可放宽。 */
  width?: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmDialog({
  title,
  description,
  children,
  confirmText = "确认",
  cancelText = "取消",
  danger = false,
  confirmDisabled = false,
  confirmDisabledReason,
  width = 420,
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
      <div className={styles.panel} style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.head}>
          <span className={styles.title}>{title}</span>
          <button className={styles.close} aria-label="关闭" onClick={onCancel}>
            {ICONS["x"]}
          </button>
        </div>

        {description && <div className={styles.body}>{description}</div>}

        {children !== undefined && children !== null && (
          <div className={styles.details}>{children}</div>
        )}

        <div className={styles.footer}>
          <button className={styles.ghost} onClick={onCancel}>
            {cancelText}
          </button>
          <button
            className={danger ? `${styles.primary} ${styles.danger}` : styles.primary}
            disabled={confirmDisabled}
            title={confirmDisabled ? confirmDisabledReason : undefined}
            onClick={() => {
              if (confirmDisabled) return;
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

import { useToasts } from "../hooks/useToasts";
import { dismissToast, type ToastKind } from "../store/toastStore";
import { ICONS } from "dasep-component"
import styles from "../styles/toast.module.scss";

/** 各类型对应的图标键（components/icons.tsx 的 ICONS）。 */
const ICON: Record<ToastKind, string> = {
  info: "info",
  success: "check",
  error: "alert",
};

/**
 * Toaster —— 全局提示层挂载点（在 App 根渲染一次即可）。
 *
 * 从 toastStore 订阅当前提示列表，在**视口居中上方**纵向堆叠；每条默认 5 秒后
 * 由 store 自动关闭，也可点右侧 ✕ 手动关闭。层级高于 Overlay，弹窗之上也能看到。
 * 无提示时不渲染任何节点。
 */
export default function Toaster() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;
  return (
    <div className={styles.viewport} role="region" aria-live="polite" aria-label="提示">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`${styles.toast} ${styles[t.kind]}`}
          role={t.kind === "error" ? "alert" : "status"}
        >
          <span className={styles.icon}>{ICONS[ICON[t.kind]]}</span>
          <span className={styles.msg}>{t.message}</span>
          {t.action && (
            <button
              type="button"
              className={styles.action}
              onClick={() => {
                t.action!.onClick();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button
            type="button"
            className={styles.close}
            aria-label="关闭提示"
            onClick={() => dismissToast(t.id)}
          >
            {ICONS["x"]}
          </button>
        </div>
      ))}
    </div>
  );
}

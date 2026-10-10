import { useRef, useState } from "react";
import { ICONS } from "../icons";
import { useWorkspace } from "../../hooks/useWorkspace";
import { useAnchoredPopup } from "./useAnchoredPopup";
import styles from "../../styles/automation.module.scss";

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * 选择工作空间（提示词下方）—— 控件 + 弹出列表。
 * 直接从 DSH 已登记工作空间里选，选中即记录目录路径。
 */
export default function WorkspaceField({
  value,
  onChange,
}: {
  /** 工作空间目录路径；"" = 未选择。 */
  value: string;
  onChange: (path: string) => void;
}) {
  const { workspaces } = useWorkspace();
  const ctlRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // 下拉式（dir=down）+ 面板左缘贴胶囊左缘向右展开（align=left）：
  // 胶囊很窄，靠右对齐会把宽面板推到左侧而越出弹窗。
  const { popupRef, popupStyle } = useAnchoredPopup(
    open,
    ctlRef,
    () => setOpen(false),
    { dir: "down", align: "left" },
  );

  const choosen = workspaces.find((w) => w.path === value);
  const shown = choosen ? choosen.title || baseName(choosen.path) : "未选择工作空间";

  return (
    <div className={styles.wsField}>
      <button
        ref={ctlRef}
        type="button"
        className={styles.wsCtl}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.wsCtlIc}>{ICONS["folder"]}</span>
        <span className={value ? styles.wsCtlText : `${styles.wsCtlText} ${styles.wsCtlPlaceholder}`}>
          {shown}
        </span>
        {ICONS["down"]}
      </button>

      {open && (
        <div
          ref={popupRef}
          className={styles.wsPanel}
          style={popupStyle}
          role="listbox"
          aria-label="选择工作空间"
        >
          {workspaces.length === 0 && (
            <div className={styles.wsEmpty}>暂无工作空间，可在聊天窗「新建会话」处创建。</div>
          )}
          {workspaces.map((w) => {
            const label = w.title || baseName(w.path);
            const sel = w.path === value;
            return (
              <div
                key={w.workspaceId}
                className={styles.wsItem}
                onClick={() => {
                  onChange(w.path);
                  setOpen(false);
                }}
              >
                <span className={styles.wsItemIc}>{ICONS["folder"]}</span>
                <span className={styles.wsItemMain}>
                  <span className={styles.wsItemTitle}>{label}</span>
                  <span className={styles.wsItemPath}>{w.path}</span>
                </span>
                {sel && <span className={styles.wsCheck}>{ICONS["check"]}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
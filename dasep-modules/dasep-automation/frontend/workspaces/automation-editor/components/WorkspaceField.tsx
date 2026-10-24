import { useRef, useState } from "react";
import { ICONS, useWorkspace, useAnchoredPopup } from '@dasep-ai/component';
import styles from "../automation.module.scss";

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** 下拉里的一项（DSH 已登记 + 默认工作空间统一归一）。 */
interface Row {
  path: string;
  label: string;
  workspaceId: string;
}

/**
 * 选择工作空间（提示词下方）—— 控件 + 弹出列表。
 *
 * 列表来源 = DSH 已登记工作空间 + **设置·默认工作空间**（`config.yml` 的 defaultWorkspace，
 * 经 useWorkspace().defaultPath 拿到）。默认工作空间可能未在 DSH 注册表登记过，但它是
 * 「设置 → 默认工作空间」里配置的、创建自动化时应默认采用的目录——所以必须作为一项
 * 展示，否则会出现「明明配了默认工作空间，这里却显示未选择 / 暂无工作空间」。
 */
export default function WorkspaceField({
  value,
  onChange,
}: {
  /** 工作空间目录路径；"" = 未选择。 */
  value: string;
  onChange: (path: string) => void;
}) {
  const { workspaces, defaultPath, default: defaultWs } = useWorkspace();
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

  // 合并默认工作空间（未登记则补为一项），保证它可见、可选、默认被选中。
  const rows: Row[] = [];
  if (defaultPath && !workspaces.some((w) => w.path === defaultPath)) {
    rows.push({
      path: defaultPath,
      label: defaultWs?.name || baseName(defaultPath),
      workspaceId: defaultWs?.workspaceId || "",
    });
  }
  for (const w of workspaces) {
    rows.push({ path: w.path, label: w.title || baseName(w.path), workspaceId: w.workspaceId });
  }

  // 选中项：匹配到 rows 用它；value 非空但不在 rows（如默认工作空间尚未登记）→ 按 value 显示目录名。
  const choosen =
    rows.find((r) => r.path === value) ??
    (value ? { path: value, label: baseName(value), workspaceId: "" } : undefined);
  const shown = choosen ? choosen.label : "未选择工作空间";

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
          {rows.length === 0 && (
            <div className={styles.wsEmpty}>暂无工作空间，可在「设置 → 默认工作空间」处配置。</div>
          )}
          {rows.map((r) => {
            const sel = r.path === value;
            return (
              <div
                key={r.path}
                className={styles.wsItem}
                onClick={() => {
                  onChange(r.path);
                  setOpen(false);
                }}
              >
                <span className={styles.wsItemIc}>{ICONS["folder"]}</span>
                <span className={styles.wsItemMain}>
                  <span className={styles.wsItemTitle}>{r.label}</span>
                  <span className={styles.wsItemPath}>{r.path}</span>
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

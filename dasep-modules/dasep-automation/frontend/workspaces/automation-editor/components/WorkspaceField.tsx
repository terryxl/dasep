import { useRef, useState } from "react";
import { ICONS, useWorkspace, WorkspaceFlow } from '@dasep-ai/component';
import styles from "../automation.module.scss";

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * 选择工作空间（提示词下方）—— 触发胶囊 + **三处共用的完整 WorkspaceFlow 浮层**。
 *
 * 与「设置·默认工作空间」「聊天窗输入框下的工作空间选择」共用同一个控件
 * （列表 + 创建新项目 + 选择本地文件夹创建项目）。自动化属于**纯选择**场景：
 * 通过 `onSelectPath` 把选中的目录路径回传给表单字段 `onChange`，不改会话指针、
 * 不持久化默认工作空间。默认工作空间（config.yml 的 defaultWorkspace）会随
 * WorkspaceFlow 的列表一起出现，因此配了默认也能直接选中。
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

  // 选中项展示名：优先 DSH 已登记标题（WorkspaceView.title），其次默认工作空间名
  // （CurrentWorkspace.name），否则回落目录名。
  const matchedWs = workspaces.find((w) => w.path === value);
  const matchedDefault = defaultPath === value ? defaultWs : undefined;
  const shown = value
    ? (matchedWs?.title ?? matchedDefault?.name ?? baseName(value))
    : "未选择工作空间";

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

      {/* 三处共用控件：列表 + 创建新项目 + 选择本地文件夹，纯选择模式回传 path。
          自动化弹窗内按钮靠上，浮层向下展开（below）；zIndex 高于编辑弹窗蒙层（OVERLAY_Z=900）。 */}
      <WorkspaceFlow
        anchor={ctlRef.current}
        open={open}
        onOpenChange={setOpen}
        placement="below"
        zIndex={950}
        onSelectPath={(path) => {
          onChange(path);
          setOpen(false);
        }}
        currentPath={value || null}
      />
    </div>
  );
}

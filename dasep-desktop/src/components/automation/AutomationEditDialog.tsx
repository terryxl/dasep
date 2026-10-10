import { useEffect, useState } from "react";
import Overlay from "../Overlay";
import { ICONS } from "../icons";
import { useWorkspace } from "../../hooks/useWorkspace";
import FrequencyField from "./FrequencyField";
import ValidityField from "./ValidityField";
import WorkspaceField from "./WorkspaceField";
import {
  DEFAULT_FREQUENCY,
  DEFAULT_VALIDITY,
  type AutomationForm,
  type AutomationItem,
} from "./automation.data";
import styles from "../../styles/automation.module.scss";

/**
 * AutomationEditDialog —— 自动化「创建 / 编辑」弹层（两者共用）。
 *
 * 字段：名称、提示词（下方选工作空间）、执行频率、有效期。
 * 执行频率 / 有效期是独立组件（各自控件 + 右上弹出层）。
 * 关闭只有 ✕ / 取消 / Esc 三条路（点遮罩不关闭）。
 */
export default function AutomationEditDialog({
  initial,
  onSubmit,
  onClose,
}: {
  /** null = 创建；有值 = 编辑该条。 */
  initial: AutomationItem | null;
  onSubmit: (form: AutomationForm) => void;
  onClose: () => void;
}) {
  // 创建工作空间默认落「设置·通用」的默认工作空间；编辑沿用原值
  const { defaultPath } = useWorkspace();

  const [name, setName] = useState(initial?.name ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [workspace, setWorkspace] = useState(initial?.workspace ?? defaultPath ?? "");
  const [frequency, setFrequency] = useState(
    initial?.frequency ?? DEFAULT_FREQUENCY,
  );
  const [validity, setValidity] = useState(initial?.validity ?? DEFAULT_VALIDITY);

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

  const canSubmit = name.trim() !== "" && prompt.trim() !== "" && workspace !== "";

  return (
    <Overlay>
      <div
        className={styles.auDlPanel}
        role="dialog"
        aria-modal="true"
        aria-label={initial ? `编辑 ${initial.name}` : "创建自动化"}
      >
        <div className={styles.auDlHead}>
          <span className={styles.auDlDot} />
          <span className={styles.auDlTitle}>{initial ? "编辑自动化" : "创建自动化"}</span>
          <button className={styles.auDlClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.auDlBody}>
          <div className={styles.auDlLabel}>名称</div>
          <input
            className={styles.auDlInput}
            value={name}
            placeholder="例如：每日销售速报"
            onChange={(e) => setName(e.target.value)}
          />

          <div className={styles.auDlLabel}>提示词</div>
          <div className={styles.auDlPromptBox}>
            <textarea
              className={styles.auDlPrompt}
              value={prompt}
              rows={3}
              placeholder="选择或输入要运行的提示词"
              onChange={(e) => setPrompt(e.target.value)}
            />
            <div className={styles.auDlPromptFoot}>
              <WorkspaceField value={workspace} onChange={setWorkspace} />
            </div>
          </div>

          <FrequencyField value={frequency} onChange={setFrequency} />

          <ValidityField value={validity} onChange={setValidity} />
        </div>

        <div className={styles.auDlFoot}>
          <button className={styles.auDlGhost} onClick={onClose}>
            取消
          </button>
          <button
            className={styles.auDlPrimary}
            disabled={!canSubmit}
            onClick={() =>
              onSubmit({
                name: name.trim(),
                prompt: prompt.trim(),
                workspace,
                frequency,
                validity,
              })
            }
          >
            {initial ? "保存修改" : "创建自动化"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
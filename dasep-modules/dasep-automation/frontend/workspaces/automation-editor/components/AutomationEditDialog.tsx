import { useEffect, useState } from "react";
import { Overlay, ICONS, useWorkspace } from "@dasep-ai/component";
import FrequencyField from "./FrequencyField";
import ValidityField from "./ValidityField";
import WorkspaceField from "./WorkspaceField";
import { useAutomationRpc } from "../services/automation.rpc";
import {
  DEFAULT_FREQUENCY,
  DEFAULT_VALIDITY,
  type AutomationForm,
  type AutomationItem,
} from "../services/automation.data";
import styles from "../automation.module.scss";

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
  /**
   * 提交表单。meta 标记创建态下频率/有效期是否被用户动过（没动 → 保存时由模型生成）。
   */
  onSubmit: (form: AutomationForm, meta: { frequencyTouched: boolean; validityTouched: boolean }) => void;
  onClose: () => void;
}) {
  // 创建工作空间默认落「设置·通用」的默认工作空间；编辑沿用原值
  const { defaultPath } = useWorkspace();
  const rpc = useAutomationRpc();

  const [name, setName] = useState(initial?.name ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  // 初始不预填 defaultPath：useWorkspace 的默认工作空间是异步加载的，先固化会拿到空串。
  // 由下方 useEffect 在 defaultPath 到位后回填（仅创建态、用户未手动选过时）。
  const [workspace, setWorkspace] = useState(initial?.workspace ?? "");
  const [workspaceTouched, setWorkspaceTouched] = useState(false);
  const [frequency, setFrequency] = useState(
    initial?.frequency ?? DEFAULT_FREQUENCY,
  );
  /**
   * 用户是否设置过执行频率：编辑态沿用任务已有频率（视为已设置）；
   * 创建态默认 false —— 没动过的话，保存时由模型生成频率。
   */
  const [frequencyTouched, setFrequencyTouched] = useState(initial !== null);
  const [validity, setValidity] = useState(initial?.validity ?? DEFAULT_VALIDITY);
  /** 同上：有效期是否用户设置过（创建态没动 → 保存时由模型生成）。 */
  const [validityTouched, setValidityTouched] = useState(initial !== null);

  // 默认工作空间异步到位后回填（仅创建态、且用户没手动改过工作空间）。
  useEffect(() => {
    if (!initial && !workspaceTouched && defaultPath) {
      setWorkspace(defaultPath);
    }
  }, [defaultPath, initial, workspaceTouched]);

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

          <div className={styles.auDlLabel}>任务描述</div>
          <div className={styles.auDlPromptBox}>
            <textarea
              className={styles.auDlPrompt}
              value={prompt}
              rows={3}
              placeholder="你可以直接输入任务，譬如：每天上午9点帮我收集财经新闻存储起来"
              onChange={(e) => setPrompt(e.target.value)}
            />
            <div className={styles.auDlPromptFoot}>
              <WorkspaceField
                value={workspace}
                onChange={(v) => {
                  setWorkspace(v);
                  setWorkspaceTouched(true);
                }}
              />
            </div>
          </div>

          <FrequencyField
            value={frequency}
            unset={!frequencyTouched}
            onChange={(v) => {
              setFrequency(v);
              setFrequencyTouched(true);
            }}
          />

          <ValidityField
            value={validity}
            unset={!validityTouched}
            onChange={(v) => {
              setValidity(v);
              setValidityTouched(true);
            }}
          />
        </div>

        <div className={styles.auDlFoot}>
          <button className={styles.auDlGhost} onClick={onClose}>
            取消
          </button>
          <button
            className={styles.auDlPrimary}
            disabled={!canSubmit}
            onClick={() =>
              onSubmit(
                {
                  name: name.trim(),
                  prompt: prompt.trim(),
                  workspace,
                  frequency,
                  validity,
                },
                { frequencyTouched, validityTouched },
              )
            }
          >
            {initial ? "保存修改" : "创建自动化"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
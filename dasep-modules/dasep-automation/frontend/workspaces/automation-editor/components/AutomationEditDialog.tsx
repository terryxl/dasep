import { useEffect, useState } from "react";
import { Overlay, ICONS, useWorkspace } from "@dasep-ai/component";
import FrequencyField from "./FrequencyField";
import ValidityField from "./ValidityField";
import WorkspaceField from "./WorkspaceField";
import { useAutomationRpc, getModelSelection } from "../services/automation.rpc";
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
  onSubmit: (form: AutomationForm) => void;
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
  const [validity, setValidity] = useState(initial?.validity ?? DEFAULT_VALIDITY);

  // 默认工作空间异步到位后回填（仅创建态、且用户没手动改过工作空间）。
  useEffect(() => {
    if (!initial && !workspaceTouched && defaultPath) {
      setWorkspace(defaultPath);
    }
  }, [defaultPath, initial, workspaceTouched]);

  /** 「用一句话生成配置」：translate（provider/model 与聊天历史翻译/摘要一致）→ 回填表单。 */
  const [generating, setGenerating] = useState(false);
  const [genMsg, setGenMsg] = useState<string | null>(null);

  const generateFromPrompt = async () => {
    if (prompt.trim() === "") return;
    setGenerating(true);
    setGenMsg(null);
    try {
      const sel = getModelSelection();
      const res = await rpc.translate({
        text: prompt.trim(),
        provider: sel?.provider,
        model: sel?.model,
      });
      if (res.ok && res.value) {
        const v = res.value;
        setName(v.name);
        setPrompt(v.prompt || prompt);
        if (v.workspace) setWorkspace(v.workspace);
        setFrequency(v.frequency);
        setValidity(v.validity);
        setGenMsg("已生成配置，请核对后保存");
      } else if (res.draft) {
        const d = res.draft;
        if (d.name) setName(d.name);
        if (d.prompt) setPrompt(d.prompt);
        if (d.workspace) setWorkspace(d.workspace);
        setFrequency(d.frequency);
        setValidity(d.validity);
        setGenMsg(
          `已生成部分配置${res.errors?.length ? `（${res.errors.join("；")}）` : ""}，请补充后保存`,
        );
      } else {
        setGenMsg(
          res.kind === "model-unavailable"
            ? "模型服务不可用，请检查模型配置"
            : (res.errors?.join("；") ?? "无法从描述生成配置，请手动填写"),
        );
      }
    } catch (err) {
      setGenMsg("生成失败：" + (err instanceof Error ? err.message : String(err)));
    } finally {
      setGenerating(false);
    }
  };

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
              placeholder="请输入你要执行的任务"
              onChange={(e) => setPrompt(e.target.value)}
            />
            <div className={styles.auDlGenRow}>
              <button
                type="button"
                className={styles.auDlGen}
                onClick={generateFromPrompt}
                disabled={generating || prompt.trim() === ""}
              >
                {generating ? "生成中…" : "用一句话生成配置"}
              </button>
              {genMsg && <span className={styles.auDlGenMsg}>{genMsg}</span>}
            </div>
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
import { useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import Segmented from "../setting/Segmented";
import type { CreatedPrompt } from "./market.data";
import styles from "../../styles/market.module.scss";

/**
 * 创建提示词表单：提交走宿主 dasep-prompts/create（写 dasep_prompt 表，DB 即唯一真相源），
 * 成功后由父级刷新列表并关闭；失败（重名 / 非法名称 / 必填缺失）在弹层内展示具体原因。
 */
export default function PromptCreate({
  onSubmit,
  onClose,
}: {
  onSubmit: (value: CreatedPrompt) => Promise<void> | void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [body, setBody] = useState("");
  const [scope, setScope] = useState("团队");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = name.trim() !== "" && body.trim() !== "" && !busy;

  const submit = async () => {
    if (name.trim() === "" || body.trim() === "") return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ name: name.trim(), desc: desc.trim(), body: body.trim(), scope });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <MarketCreateDialog
      title="创建提示词"
      color="#6d7bff"
      submitLabel="创建提示词"
      canSubmit={canSubmit}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="kebab-case 命名，例如 sales-话术（字母/数字/连字符）"
        onChange={(e) => setName(e.target.value)}
      />

      <div className={styles.cfLabel}>一句话描述</div>
      <input
        className={styles.cfInput}
        value={desc}
        placeholder="这则提示词解决什么问题"
        onChange={(e) => setDesc(e.target.value)}
      />

      <div className={styles.cfLabel}>提示词正文</div>
      <textarea
        className={styles.cfTextarea}
        value={body}
        placeholder="写下角色、输入、步骤与输出要求；可用 {{变量}} 占位。"
        onChange={(e) => setBody(e.target.value)}
      />

      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>可见范围</span>
        <Segmented options={["团队", "社区"]} value={scope} onChange={setScope} />
      </div>
    </MarketCreateDialog>
  );
}

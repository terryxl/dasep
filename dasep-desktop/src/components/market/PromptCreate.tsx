import { useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import Segmented from "../setting/Segmented";
import type { CreatedPrompt } from "./market.data";
import styles from "../../styles/market.module.scss";

/** 创建提示词表单。 */
export default function PromptCreate({
  onSubmit,
  onClose,
}: {
  onSubmit: (value: CreatedPrompt) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [body, setBody] = useState("");
  const [scope, setScope] = useState("团队");

  const canSubmit = name.trim() !== "" && body.trim() !== "";

  return (
    <MarketCreateDialog
      title="创建提示词"
      color="#6d7bff"
      submitLabel="创建提示词"
      canSubmit={canSubmit}
      onClose={onClose}
      onSubmit={() => onSubmit({ name: name.trim(), desc: desc.trim(), body: body.trim(), scope })}
    >
      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="例如：销售话术生成"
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
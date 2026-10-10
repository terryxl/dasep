import { useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import Toggle from "../setting/Toggle";
import type { CreatedSkill } from "./market.data";
import styles from "../../styles/market.module.scss";

/** 创建技能表单。 */
export default function SkillCreate({
  onSubmit,
  onClose,
}: {
  onSubmit: (value: CreatedSkill) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [slash, setSlash] = useState("");
  const [steps, setSteps] = useState("");
  const [useConn, setUseConn] = useState(true);
  const [useFile, setUseFile] = useState(false);

  const canSubmit = name.trim() !== "";

  return (
    <MarketCreateDialog
      title="创建技能"
      color="#a78bfa"
      submitLabel="创建技能"
      canSubmit={canSubmit}
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          name: name.trim(),
          desc: desc.trim(),
          slash: slash.trim(),
          steps: steps.trim(),
          useConn,
          useFile,
        })
      }
    >
      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="例如：月度对账助手"
        onChange={(e) => setName(e.target.value)}
      />

      <div className={styles.cfLabel}>描述</div>
      <input
        className={styles.cfInput}
        value={desc}
        placeholder="技能做什么、适合谁用"
        onChange={(e) => setDesc(e.target.value)}
      />

      <div className={styles.cfLabel}>触发指令</div>
      <input
        className={styles.cfInput}
        value={slash}
        placeholder="/reconcile（可留空）"
        onChange={(e) => setSlash(e.target.value)}
      />

      <div className={styles.cfLabel}>执行步骤</div>
      <textarea
        className={styles.cfTextarea}
        value={steps}
        placeholder="描述技能运行时依次执行的步骤与判断条件。"
        onChange={(e) => setSteps(e.target.value)}
      />

      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>访问连接器</span>
        <Toggle on={useConn} onChange={setUseConn} />
      </div>
      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>读写本地文件</span>
        <Toggle on={useFile} onChange={setUseFile} />
      </div>
    </MarketCreateDialog>
  );
}
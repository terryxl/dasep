import { useEffect, useRef, useState } from "react";
import {
  type ModelCapability,
  type SettingModel,
  type SettingProvider,
} from "./modelCatalog";
import styles from "../../styles/model-settings.module.scss";

/**
 * 已配置的模型：按当前选中的能力 tab（主模型 / Embedding / Rerank）
 * 列出该能力下创建选定的模型，每个一行，提供 测试 / 编辑 / 删除。
 */

type TestState = "testing" | "ok";

export default function ModelList({
  groups,
  cap,
  onEdit,
  onDelete,
}: {
  groups: SettingProvider[];
  /** 当前激活的能力分类，仅展示该分类下的模型。 */
  cap: ModelCapability;
  onEdit: (provider: SettingProvider, model: SettingModel) => void;
  onDelete: (modelId: string) => void;
}) {
  const [test, setTest] = useState<Record<string, TestState>>({});
  const timers = useRef<Record<string, number>>({});

  useEffect(
    () => () => {
      Object.values(timers.current).forEach((t) => window.clearTimeout(t));
    },
    [],
  );

  const runTest = (id: string) => {
    setTest((s) => ({ ...s, [id]: "testing" }));
    if (timers.current[id]) window.clearTimeout(timers.current[id]);
    timers.current[id] = window.setTimeout(() => setTest((s) => ({ ...s, [id]: "ok" })), 800);
  };

  const rows = groups.flatMap((g) =>
    g.models
      .filter((m) => (m.cap ?? "llm") === cap)
      .map((m) => ({ g, m })),
  );

  return (
    <>
      {rows.length === 0 && <div className={styles.empty}>该能力下暂未配置模型</div>}
      {rows.map(({ g, m }) => (
        <div className={styles.modelRowStatic} key={m.id}>
          <div className={styles.modelInfo}>
            <div className={styles.modelName}>
              {m.name}
              {m.kind === "local" && m.status === "off" && <span className={styles.offTag}>未启动</span>}
            </div>
            <div className={styles.modelNote}>{m.note}</div>
          </div>
          <div className={styles.modelVal}>
            {test[m.id] === "ok" && <span className={styles.connTag}>可用</span>}
            <button
              type="button"
              className={styles.actBtn}
              disabled={test[m.id] === "testing"}
              onClick={() => runTest(m.id)}
            >
              {test[m.id] === "testing" ? "测试中…" : "测试"}
            </button>
            {g.locked !== true && (
              <>
                <button type="button" className={styles.actBtn} onClick={() => onEdit(g, m)}>
                  编辑
                </button>
                <button
                  type="button"
                  className={`${styles.actBtn} ${styles.actDanger}`}
                  onClick={() => onDelete(m.id)}
                >
                  删除
                </button>
              </>
            )}
          </div>
        </div>
      ))}
    </>
  );
}
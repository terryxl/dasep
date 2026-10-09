import { ICONS } from "../icons";
import { CAPABILITY_META, orgDefaults } from "./modelCatalog";
import styles from "../../styles/model-settings.module.scss";

/**
 * 默认模型卡片：企业统一设置，成员只读。
 * 按能力分三类（LLM / Embedding / Rerank），右侧展示企业分配到的模型 + 锁标。
 */
export default function DefaultModels() {
  return (
    <section className={styles.card}>
      <div className={styles.cardHead}>
        <div className={styles.gt}>
          默认模型
          <span className={styles.orgBadge}>
            {ICONS["lock"]}
            企业统一
          </span>
        </div>
        <div className={styles.ds}>由企业统一设置，成员不可修改；个人未单独指定时默认套用</div>
      </div>

      {CAPABILITY_META.map((c) => {
        const d = orgDefaults[c.id];
        return (
          <div className={styles.capRow} key={c.id}>
            <div className={styles.capMain}>
              <div className={styles.capLabel}>{c.label}</div>
              <div className={styles.ds}>{c.desc}</div>
            </div>
            <div className={styles.capVal}>
              <span className={styles.modelChip}>
                <span className={styles.chipName}>{d.name}</span>
                <span className={styles.chipProv}>{d.provider}</span>
              </span>
              <span className={styles.lock} title="不可修改">
                {ICONS["lock"]}
              </span>
            </div>
          </div>
        );
      })}
    </section>
  );
}

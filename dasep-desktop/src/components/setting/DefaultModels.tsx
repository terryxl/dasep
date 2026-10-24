import { ICONS } from "@dasep-ai/component"
import { CAPABILITY_META, type OrgModels } from "./modelCatalog"
import { settingsStyles as styles } from "@dasep-ai/component";

/**
 * 企业模型卡片：企业统一设置，成员只读。
 * 按能力分三类（LLM / Embedding / Rerank），右侧展示企业分配到的模型 + 锁标。
 *
 * 数据来自 DSH 真实存储（`useConfiguredModels` 的 `orgModels`）：
 * LLM 取 `llm-pi-ai.providers` 里 `apiKeyEnv` 带云端标记的路由，Embedding / Rerank 取
 * `dasep-models.models` 里 `source === 'cloud'` 的条目。**企业没下发就显示未下发**，
 * 不再像早先那样读 mock 的 `orgDefaults` 编造一个本机并不存在的模型。
 */
export default function DefaultModels({ org }: { org: OrgModels }) {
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
        const d = org[c.id];
        return (
          <div className={styles.capRow} key={c.id}>
            <div className={styles.capMain}>
              <div className={styles.capLabel}>{c.label}</div>
              <div className={styles.ds}>{c.desc}</div>
            </div>
            <div className={styles.capVal}>
              {d === null ? (
                <span className={styles.ds}>企业尚未下发</span>
              ) : (
                <>
                  <span className={styles.modelChip}>
                    <span className={styles.chipName}>{d.name}</span>
                    <span className={styles.chipProv}>{d.provider}</span>
                  </span>
                  <span className={styles.lock} title="不可修改">
                    {ICONS["lock"]}
                  </span>
                </>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

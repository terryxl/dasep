import { MARKET_SOURCES, type MarketSourceFilter } from "./market.data";
import styles from "../../styles/market.module.scss";

/** 来源筛选 chips（二级 tab）：全部来源 / 官方 / 团队市场 / 社区市场 / 待审核。 */
export default function MarketFilters({
  source,
  onSource,
}: {
  source: MarketSourceFilter;
  onSource: (source: MarketSourceFilter) => void;
}) {
  return (
    <div className={styles.chips}>
      {MARKET_SOURCES.map((s) => (
        <button
          key={s.id}
          type="button"
          className={source === s.id ? `${styles.chip} ${styles.chipOn}` : styles.chip}
          onClick={() => onSource(s.id)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}
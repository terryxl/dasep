import type { MarketCardProps } from "./market.data";
import { MARKET_ICONS } from "./marketIcons";
import styles from "../../styles/market.module.scss";

/** 连接器卡片：接入 / 已连接 / 更新（图标绿色渐变）；点击卡片打开详情。 */
export default function ConnectorCard({ item, state, onInstall, onDetail }: MarketCardProps) {
  const installed = state === "installed";
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      <div className={styles.hd}>
        <div className={`${styles.ic} ${styles.icConn}`}>{MARKET_ICONS[item.icon]}</div>
        <div className={styles.hdMain}>
          <div className={styles.name}>{item.name}</div>
          <div className={styles.meta}>{item.meta}</div>
        </div>
      </div>
      <div className={styles.ds}>{item.desc}</div>
      <div className={styles.ft}>
        <span className={styles.rate}>★ {item.rate}</span>
        <span className={styles.installs}>{item.installs} 次接入</span>
        {installed ? (
          <span className={`${styles.st} ${styles.stOk}`}>已连接</span>
        ) : state === "update" ? (
          <span className={`${styles.st} ${styles.stWarn}`}>待更新</span>
        ) : (
          <span className={`${styles.st} ${styles.stCyan}`}>未接入</span>
        )}
        <button
          type="button"
          className={installed ? `${styles.btn} ${styles.btnInstalled}` : styles.btn}
          onClick={(e) => {
            e.stopPropagation();
            onInstall(item.id);
          }}
          disabled={installed}
        >
          {installed ? "已连接" : state === "update" ? "更新" : "接入"}
        </button>
      </div>
    </div>
  );
}
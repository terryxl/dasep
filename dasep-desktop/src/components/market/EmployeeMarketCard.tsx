import type { MarketCardProps } from "./market.data";
import { MARKET_ICONS } from "./marketIcons";
import styles from "../../styles/market.module.scss";

/** 数字员工市场卡片（S27）：模板商品，采纳 = 复制模板创建自己的数字员工。
 *  点击卡片打开详情；已采纳时右上角无 ⋯ 菜单（员工归「数字员工」工作区管理）。 */
export default function EmployeeMarketCard({
  item,
  state,
  onInstall,
  onDetail,
  authState,
}: MarketCardProps) {
  const adopted = state === "installed";
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      <div className={styles.hd}>
        <div className={`${styles.ic} ${styles.icSkill}`}>{MARKET_ICONS[item.icon] ?? MARKET_ICONS["user"]}</div>
        <div className={styles.hdMain}>
          <div className={styles.name}>{item.name}</div>
          <div className={styles.meta}>{item.meta}</div>
        </div>
      </div>
      <div className={styles.ds}>{item.desc}</div>
      <div className={styles.ft}>
        {authState === "pending" ? (
          <span className={`${styles.st} ${styles.stWarn}`}>审核中</span>
        ) : authState === "rejected" ? (
          <span className={`${styles.st} ${styles.stOff}`}>未授权</span>
        ) : adopted ? (
          <span className={`${styles.st} ${styles.stOk}`}>已采纳</span>
        ) : (
          <span className={`${styles.st} ${styles.stCyan}`}>模板</span>
        )}
        <button
          type="button"
          className={adopted ? `${styles.btn} ${styles.btnInstalled}` : styles.btn}
          onClick={(e) => {
            e.stopPropagation();
            onInstall(item.id);
          }}
          disabled={adopted}
        >
          {adopted ? "已采纳" : "采纳"}
        </button>
      </div>
    </div>
  );
}

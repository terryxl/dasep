import type { MarketCardProps } from "./market.data";
import { MARKET_ICONS } from "./marketIcons";
import CardActions from "./CardActions";
import styles from "../../styles/market.module.scss";

/** 提示词卡片：安装 / 已安装 / 更新；点击卡片打开详情；
 *  已安装时 hover 右上角浮现「使用」图标 + ⋯ 菜单（停用/启用、编辑、卸载）。 */
export default function PromptCard({
  item,
  state,
  onInstall,
  onDetail,
  onUse,
  enabled,
  onToggleEnabled,
  onEdit,
  onRemove,
}: MarketCardProps) {
  const installed = state === "installed";
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      {installed && (
        <CardActions
          enabled={enabled}
          onToggleEnabled={onToggleEnabled}
          onEdit={onEdit !== undefined ? () => onEdit(item) : undefined}
          onRemove={onRemove !== undefined ? () => onRemove(item) : undefined}
          onUse={onUse !== undefined ? () => onUse(item) : undefined}
        />
      )}
      <div className={styles.hd}>
        <div className={styles.ic}>{MARKET_ICONS[item.icon]}</div>
        <div className={styles.hdMain}>
          <div className={styles.name}>{item.name}</div>
          <div className={styles.meta}>{item.meta}</div>
        </div>
      </div>
      <div className={styles.ds}>{item.desc}</div>
      <div className={styles.ft}>
        <span className={styles.rate}>★ {item.rate}</span>
        <span className={styles.installs}>{item.installs} 次安装</span>
        {installed ? (
          <span className={`${styles.st} ${enabled === false ? styles.stOff : styles.stOk}`}>
            {enabled === false ? "已停用" : "启用中"}
          </span>
        ) : state === "update" ? (
          <span className={`${styles.st} ${styles.stWarn}`}>待更新</span>
        ) : (
          <span className={`${styles.st} ${styles.stCyan}`}>未安装</span>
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
          {installed ? "已安装" : state === "update" ? "更新" : "安装"}
        </button>
      </div>
    </div>
  );
}

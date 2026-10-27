import type { MarketCardProps } from "./market.data";
import { MARKET_ICONS } from "./marketIcons";
import CardActions from "./CardActions";
import styles from "../../styles/market.module.scss";

/** 技能卡片：安装 / 已安装 / 更新（图标青色渐变）；点击卡片打开详情；
 *  已安装时 hover 右上角浮现「使用」图标 + ⋯ 菜单（停用/启用、编辑、卸载）。 */
export default function SkillCard({
  item,
  state,
  onInstall,
  onDetail,
  onUse,
  enabled,
  onToggleEnabled,
  onEdit,
  onRemove,
  authState,
}: MarketCardProps) {
  const installed = state === "installed";
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      {installed && (
        <CardActions
          enabled={enabled}
          onToggleEnabled={onToggleEnabled}
          onEdit={onEdit !== undefined ? () => onEdit(item) : undefined}
          // 系统内置技能不允许卸载（卸载 = 删除），菜单不渲染「卸载」项
          onRemove={onRemove !== undefined && item.canRemove !== false ? () => onRemove(item) : undefined}
          onUse={onUse !== undefined ? () => onUse(item) : undefined}
        />
      )}
      <div className={styles.hd}>
        <div className={`${styles.ic} ${styles.icSkill}`}>{MARKET_ICONS[item.icon]}</div>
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
        ) : installed ? (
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

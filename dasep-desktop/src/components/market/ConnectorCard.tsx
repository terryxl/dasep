import type { MarketCardProps } from "./market.data";
import { MARKET_ICONS } from "./marketIcons";
import CardActions from "./CardActions";
import styles from "../../styles/market.module.scss";

/** 连接器卡片：接入 / 已连接 / 更新（图标绿色渐变）；点击卡片打开详情；
 *  已安装时 hover 右上角浮现「使用」图标（打开详情）+ ⋯ 菜单（停用/启用、编辑、卸载），
 *  弹出层风格参考技能卡片。 */
export default function ConnectorCard({
  item,
  state,
  onInstall,
  onConnect,
  onDetail,
  onUse,
  onAddItem,
  enabled,
  onToggleEnabled,
  onEdit,
  onRemove,
  authState,
}: MarketCardProps) {
  const installed = state === "installed";
  // 菜单门禁改按「是否有实例」判断（state !== "not"），而非仅 enabled：
  // connecting / failed / disabled 都是有实例的状态，应提供 停用·启用 / 编辑 / 卸载；
  // 仅 "not"（真正未接入、无任何实例）才只显示「接入」。
  const hasInstance = state !== "not";
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      {/* 连接器卡片 hover 一律显示浮层（区别于技能/提示词只对已安装显示）：
          ⋯ 菜单：未接入时只有「接入 + 编辑」（编辑 = 预填默认配置的配置表单，无实例故无「卸载」）；
          有实例后追加 停用/启用、编辑、卸载。 */}
      <CardActions
        enabled={enabled}
        onToggleEnabled={hasInstance && onToggleEnabled !== undefined ? () => onToggleEnabled(enabled === true) : undefined}
        // 编辑常驻：已接入 → 预填实例的「编辑连接器」；未接入 → 父级兜底打开预填默认配置的「配置连接」表单。
        onEdit={onEdit !== undefined ? () => onEdit(item) : undefined}
        onRemove={hasInstance && onRemove !== undefined ? () => onRemove(item) : undefined}
        onUse={onUse !== undefined ? () => onUse(item) : undefined}
        onAddItem={onAddItem !== undefined ? () => onAddItem(item) : undefined}
        useTitle="打开详情"
      />
      <div className={styles.hd}>
        <div className={`${styles.ic} ${styles.icConn}`}>{MARKET_ICONS[item.icon]}</div>
        <div className={styles.hdMain}>
          {/* 恰好一个实例时显示实例名（与编辑弹窗「服务器名称」一致，避免「卡片叫 A、编辑里叫 B」的错位）。 */}
          <div className={styles.name}>{item.instanceName ?? item.name}</div>
          <div className={styles.meta}>{item.meta}</div>
        </div>
      </div>
      <div className={styles.ds}>{item.desc}</div>
      <div className={styles.ft}>
        {/* 评分不展示：market.data 的 rate 是写死的 5.0（P0 假数据），连接器卡片不放假指标。 */}
        <span className={styles.installs}>{item.installs} 次接入</span>
        {authState === "pending" ? (
          <span className={`${styles.st} ${styles.stWarn}`}>审核中</span>
        ) : authState === "rejected" ? (
          <span className={`${styles.st} ${styles.stOff}`}>未授权</span>
        ) : installed ? (
          <span className={`${styles.st} ${styles.stOk}`}>已连接</span>
        ) : state === "connecting" ? (
          <span className={`${styles.st} ${styles.stWarn}`}>连接中…</span>
        ) : state === "failed" ? (
          <span className={`${styles.st} ${styles.stFail}`}>连接失败</span>
        ) : state === "disabled" ? (
          <span className={`${styles.st} ${styles.stOff}`}>已停用</span>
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
            // 连接失败 / 已停用：打开详情页（含「测试连接」+ 启用开关），不要在卡片上重建实例。
            if (state === "failed" || state === "disabled") {
              onDetail(item);
              return;
            }
            // 未接入 / 连接中 → 有专用接入回调（打开创建实例表单并落库）优先；否则退回通用 onInstall。
            if (onConnect) onConnect(item);
            else onInstall(item.id);
          }}
          disabled={installed || state === "connecting"}
        >
          {installed
            ? "已连接"
            : state === "connecting"
              ? "连接中…"
              : state === "failed"
                ? "查看"
                : state === "disabled"
                  ? "查看"
                  : state === "update"
                    ? "更新"
                    : "接入"}
        </button>
      </div>
    </div>
  );
}

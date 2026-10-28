import type { MarketCardProps } from "../../../../../../dasep-desktop/src/components/market/market.data";
import { employeeAvatar } from "./employeeAvatars";
import styles from "../../../../../../dasep-desktop/src/styles/market.module.scss";

/** 数字员工市场卡片（S27）：模板商品，雇用 = 复制模板创建自己的数字员工。
 *  点击卡片打开详情；已雇用时右上角无 ⋯ 菜单（员工归「数字员工」工作区管理）。
 *  头像：内置模板按名字分色（飞书机器人风格渐变 + 职责图标），未命中走默认蓝人形。
 *  本组件归属 dasep-employee 模块 frontend（员工相关 UI 与模块同仓）。 */
export default function EmployeeMarketCard({
  item,
  state,
  onInstall,
  onDetail,
  authState,
}: MarketCardProps) {
  const adopted = state === "installed";
  const avatar = employeeAvatar(item.name);
  return (
    <div className={styles.card} onClick={() => onDetail(item)}>
      <div className={styles.hd}>
        <div
          className={`${styles.ic} ${styles.icSkill}`}
          style={avatar.bg ? { background: avatar.bg } : undefined}
        >
          {avatar.icon}
        </div>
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
          <span className={`${styles.st} ${styles.stOk}`}>已雇用</span>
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
          {adopted ? "已雇用" : "雇用"}
        </button>
      </div>
    </div>
  );
}

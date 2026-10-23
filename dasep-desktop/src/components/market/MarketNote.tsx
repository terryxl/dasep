import { ICONS } from "@dasep-ai/component"
import styles from "../../styles/market.module.scss";

/** 市场底部说明条。 */
export default function MarketNote() {
  return (
    <div className={styles.note}>
      {ICONS["bulb"]}
      新加内容需提交审核后进入市场 · 个人与团队市场均可发布，支持评分与自动更新
    </div>
  );
}
import type { MarketItem, MarketState } from "./market.data";
import MarketDetail from "./MarketDetail";
import styles from "../../styles/market.module.scss";

/** 连接器详情弹窗。 */
export default function ConnectorDetail({
  item,
  state,
  onInstall,
  onClose,
}: {
  item: MarketItem;
  state: MarketState;
  onInstall: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <MarketDetail item={item} state={state} onInstall={onInstall} onClose={onClose}
      sections={
        <>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>接入方式</div>
            <p className={styles.dlSecB}>
              在「{item.name}」中完成授权后即可建立系统间数据同步；支持定时摘要、审计副本与失败重发。
            </p>
          </section>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>授权与权限</div>
            <p className={styles.dlSecB}>
              连接状态与数据域权限隔离可在「我的连接器」中管理，撤销授权即停止同步。
            </p>
          </section>
        </>
      }
    />
  );
}
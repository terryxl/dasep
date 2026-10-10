import type { MarketItem, MarketState } from "./market.data";
import MarketDetail from "./MarketDetail";
import styles from "../../styles/market.module.scss";

/** 技能详情弹窗。 */
export default function SkillDetail({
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
            <div className={styles.dlSecT}>运行方式</div>
            <p className={styles.dlSecB}>
              「{item.name}」以技能形式挂载到 AI 会话，收到指令后按设定步骤自动编排执行，
              并支持回调审批与连接器。
            </p>
          </section>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>运行条件</div>
            <p className={styles.dlSecB}>
              安装后可在「我的技能」中开启 / 关闭运行，并控制该技能可访问的模型与数据域。
            </p>
          </section>
        </>
      }
    />
  );
}